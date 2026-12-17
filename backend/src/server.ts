import "dotenv/config";
import { initTracing, shutdownTracing } from "./lib/tracing";
import { createApp } from "./app";
import { config } from "./config";
import { prisma } from "./db";
import { startIndexer } from "./indexer";
import { createShutdownHandler } from "./lib/shutdown";
import { startCleanupJob, type CleanupTargetStore } from "./lib/cleanup";
import { startArchiveJob } from "./lib/archiver";
import { IndexerLeaseManager, createPrismaLeaseStore } from "./lib/indexerLease";
import { startWebhookRetryWorker } from "./lib/webhooks";
import { startReconciliationJob } from "./lib/reconciliation";
import {
  compareContractIds,
  describeFreshness,
  expectedContractSettingsFromConfig,
  loadDeploymentRecord,
  resolveDeploymentsFile,
  verifyContractConfigurationSync,
} from "./lib/contractFreshness";

async function main() {
  await initTracing();
  await prisma.$connect();

  // Contract ids for the latest deploy: production must not start against
  // superseded contracts (issue #558). Development keeps the loud warning.
  const deploymentsFile = resolveDeploymentsFile(process.env);
  const deploymentRecord = deploymentsFile ? loadDeploymentRecord(deploymentsFile) : null;
  const freshness = compareContractIds(
    {
      escrow: config.ESCROW_CONTRACT_ID,
      dispute: config.DISPUTE_CONTRACT_ID,
      reputation: config.REPUTATION_CONTRACT_ID,
    },
    deploymentRecord,
  );
  const freshnessWarning = describeFreshness(freshness);
  if (freshnessWarning) {
    if (config.NODE_ENV === "production" && freshness.status === "stale") {
      throw new Error(`${freshnessWarning}\nRefusing to start production with stale contract IDs.`);
    }
    console.warn(freshnessWarning);
  }

  // Automated contract configuration drift check (issue #316). In production a
  // drift is fatal instead of only a warning.
  if (
    config.ESCROW_CONTRACT_ID ||
    config.DISPUTE_CONTRACT_ID ||
    config.REPUTATION_CONTRACT_ID ||
    config.USDC_CONTRACT_ID ||
    config.XLM_CONTRACT_ID
  ) {
    try {
      const sync = await verifyContractConfigurationSync(
        expectedContractSettingsFromConfig(config, deploymentRecord),
      );
      if (sync.status === "drifted" && config.NODE_ENV === "production") {
        throw new Error("On-chain contract configuration drift detected; refusing production startup.");
      }
    } catch (err) {
      if (config.NODE_ENV === "production") throw err;
      console.warn("[config] Contract configuration verification warning:", err);
    }
  }

  const app = await createApp();
  // Keep the `listen` handle: closing it is what lets in-flight requests finish
  // instead of being cut off mid-response (issue #26).
  const server = app.listen(config.PORT, () => {
    console.log(`Backend running on port ${config.PORT} [${config.NODE_ENV}]`);
  });

  // The handle is what a SIGTERM uses to clear the polling interval.
  const indexer = startIndexer();

  // Housekeeping retention cleanup (issues #239, #554). A cross-replica lease
  // elects one leader so replicas do not duplicate sweeps.
  const leaseDefaults = {
    ttlMs: config.INDEXER_LEASE_TTL_MS,
    heartbeatMs: Math.min(
      config.INDEXER_LEASE_HEARTBEAT_MS,
      Math.max(250, Math.floor(config.INDEXER_LEASE_TTL_MS / 2)),
    ),
    log: (message: string) => console.warn(message),
  };
  const cleanupLease = new IndexerLeaseManager({
    store: createPrismaLeaseStore(prisma),
    network: "internal",
    contractIds: ["cleanup"],
    ...leaseDefaults,
  });
  await cleanupLease.acquire();
  cleanupLease.start();
  const cleanup = startCleanupJob({
    stores: {
      authNonce: prisma.authNonce as unknown as CleanupTargetStore,
      userSession: prisma.userSession as unknown as CleanupTargetStore,
      emailVerificationToken: prisma.emailVerificationToken as unknown as CleanupTargetStore,
      webhookDelivery: prisma.webhookDelivery as unknown as CleanupTargetStore,
    },
    intervalMs: config.CLEANUP_INTERVAL_MS,
    batchSize: config.CLEANUP_BATCH_SIZE,
    webhookSuccessRetentionDays: config.WEBHOOK_DELIVERY_SUCCESS_RETENTION_DAYS,
    webhookDeadLetterRetentionDays: config.WEBHOOK_DELIVERY_DEAD_LETTER_RETENTION_DAYS,
    isLeader: () => cleanupLease.isLeader,
  });

  // Scheduled soft-archival of terminal jobs (issue #553). Disabled unless
  // ARCHIVE_INTERVAL_MS > 0; runs on one leader replica at a time.
  let archiveLease: IndexerLeaseManager | null = null;
  if (config.ARCHIVE_INTERVAL_MS > 0) {
    archiveLease = new IndexerLeaseManager({
      store: createPrismaLeaseStore(prisma),
      network: "internal",
      contractIds: ["archive"],
      ...leaseDefaults,
    });
    await archiveLease.acquire();
    archiveLease.start();
  }
  const archive = startArchiveJob({
    intervalMs: config.ARCHIVE_INTERVAL_MS,
    retentionDays: config.ARCHIVE_RETENTION_DAYS,
    batchSize: config.ARCHIVE_BATCH_SIZE,
    dryRun: config.ARCHIVE_DRY_RUN,
    encryptionKey: config.ARCHIVE_ENCRYPTION_KEY,
    isLeader: () => (archiveLease ? archiveLease.isLeader : true),
  });

  // Automated webhook delivery retry worker with exponential backoff (issue #379)
  const webhookRetry = startWebhookRetryWorker({
    store: prisma,
  });

  // Periodic on-chain vs database reconciliation (#503). Only runs when at
  // least one contract is configured; dry-run/admin/CLI remain available.
  const reconciliation =
    config.ESCROW_CONTRACT_ID && config.RECONCILIATION_INTERVAL_MS > 0
      ? startReconciliationJob({ trigger: "scheduled" })
      : { stop: () => undefined };

  const shutdown = createShutdownHandler({
    stopIndexer: async () => {
      cleanup.stop();
      webhookRetry.stop();
      reconciliation.stop();
      archive.stop();
      await cleanupLease.stop();
      if (archiveLease) await archiveLease.stop();
      return indexer.stop();
    },
    closeServer: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
    disconnect: async () => {
      await prisma.$disconnect();
      await shutdownTracing();
    },
    exit: (code) => process.exit(code),
  });

  // Render (and `docker stop`) send SIGTERM; Ctrl+C sends SIGINT. Both drain.
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

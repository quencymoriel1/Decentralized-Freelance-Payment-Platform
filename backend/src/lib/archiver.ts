/**
 * backend/src/lib/archiver.ts
 *
 * Historical job archival for completed and refunded jobs (issues #272, #553).
 *
 * Archival is a *soft* operation: the job row and its relational graph stay in
 * place, and `Job.archivedAt` hides it from active listings while an
 * `ArchivedJob` row keeps an auditable, PII-minimized snapshot. Nothing is
 * hard-deleted, so:
 * - `Rating` rows stay intact and reputation aggregates/history never drift.
 * - A job can be restored by clearing `archivedAt` (the archived snapshot row
 *   is removed in the same transaction).
 * - Audit/financial data remains queryable by id and through the authorized
 *   admin archive API.
 *
 * Optional disk exports are encrypted with AES-256-GCM and written
 * asynchronously with owner-only permissions (0600). Plaintext synchronous
 * dumps are not supported. The snapshot redacts free-text PII (message bodies,
 * proposal cover letters, rating comments, attachment URLs) while keeping the
 * financial, rating-score and audit fields.
 */

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { PrismaClient, Prisma } from "@prisma/client";
import { withTransactionRetry } from "./transactionRetry";

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const REDACTED = "[redacted]";

export const ARCHIVE_SNAPSHOT_VERSION = 2;

export interface ArchiveOptions {
  retentionDays?: number;
  batchSize?: number;
  dryRun?: boolean;
  /**
   * Optional directory for encrypted JSON exports. Requires an encryption key
   * (`options.encryptionKey` or `ARCHIVE_ENCRYPTION_KEY`). Exports are
   * `.json.enc` files written asynchronously with mode 0600.
   */
  exportDir?: string;
  encryptionKey?: string;
  now?: Date;
  /** Maximum batches to process in one run (default 100). */
  maxBatches?: number;
}

export interface ArchiveResult {
  eligibleCount: number;
  archivedCount: number;
  skippedCount: number;
  errorCount: number;
  exportedCount: number;
  dryRun: boolean;
  cutoffDate: Date;
  errors: Array<{ jobId: string; error: string }>;
}

// ---------------------------------------------------------------------------
// Encryption helpers
// ---------------------------------------------------------------------------

/** Parse a 32-byte archive export key from hex (64 chars), base64, or raw 32-char UTF-8. */
export function parseArchiveEncryptionKey(raw: string | undefined): Buffer {
  if (!raw || raw.trim() === "") {
    throw new Error(
      "ARCHIVE_ENCRYPTION_KEY is required when exporting archive snapshots (32 bytes: 64 hex chars or base64)",
    );
  }
  const trimmed = raw.trim();
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    key = Buffer.from(trimmed, "hex");
  } else {
    key = Buffer.from(trimmed, "base64");
    if (key.length !== 32) {
      const utf8 = Buffer.from(trimmed, "utf8");
      if (utf8.length === 32) key = utf8;
    }
  }
  if (key.length !== 32) {
    throw new Error(
      "ARCHIVE_ENCRYPTION_KEY must decode to 32 bytes (64 hex chars, base64, or 32 UTF-8 characters)",
    );
  }
  return key;
}

/** Encrypt a snapshot as an AES-256-GCM JSON envelope (no plaintext on disk). */
export function encryptArchiveSnapshot(snapshot: unknown, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(snapshot), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    alg: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    data: ciphertext.toString("base64"),
  });
}

/** Decrypt an envelope produced by `encryptArchiveSnapshot`. */
export function decryptArchiveSnapshot(envelope: string, key: Buffer): unknown {
  const parsed = JSON.parse(envelope) as {
    alg?: string;
    iv?: string;
    tag?: string;
    data?: string;
  };
  if (parsed.alg !== "aes-256-gcm" || !parsed.iv || !parsed.tag || !parsed.data) {
    throw new Error("Unsupported or malformed archive export envelope");
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(parsed.iv, "base64"),
  );
  decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(parsed.data, "base64")),
    decipher.final(),
  ]);
  return JSON.parse(plaintext.toString("utf8"));
}

function safeFileNamePart(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

/**
 * Write an encrypted archive export asynchronously with strict permissions.
 * The directory is created/limited to 0700 and the file is written 0600.
 */
export async function writeEncryptedArchiveExport(
  exportDir: string,
  jobId: string,
  snapshot: unknown,
  rawKey: string,
): Promise<string> {
  const key = parseArchiveEncryptionKey(rawKey);
  const resolvedDir = path.resolve(exportDir);
  await fsp.mkdir(resolvedDir, { recursive: true, mode: 0o700 });
  await fsp.chmod(resolvedDir, 0o700).catch(() => undefined);
  const filePath = path.join(resolvedDir, `job-${safeFileNamePart(jobId)}.json.enc`);
  const payload = encryptArchiveSnapshot(snapshot, key);
  await fsp.writeFile(filePath, payload, { encoding: "utf8", mode: 0o600 });
  await fsp.chmod(filePath, 0o600).catch(() => undefined);
  return filePath;
}

// ---------------------------------------------------------------------------
// Snapshot construction (PII-minimized)
// ---------------------------------------------------------------------------

function asString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "object" && value !== null && "toString" in value) {
    return (value as { toString: () => string }).toString();
  }
  return String(value);
}

function asIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

/**
 * Build the audit snapshot. Free-text PII is redacted; financial, status,
 * rating-score and provenance fields are retained.
 */
export function buildArchiveSnapshot(
  job: Record<string, any>,
  chainEvents: Array<Record<string, any>>,
  now: Date,
): Record<string, unknown> {
  return {
    schemaVersion: ARCHIVE_SNAPSHOT_VERSION,
    piiMinimized: true,
    job: {
      id: job.id,
      escrowId: asString(job.escrowId),
      clientId: job.clientId,
      freelancerId: job.freelancerId ?? null,
      title: job.title,
      description: job.description,
      asset: job.asset,
      totalAmount: asString(job.totalAmount),
      status: job.status,
      isVerified: job.isVerified,
      tags: job.tags ?? [],
      createdAt: asIso(job.createdAt),
      updatedAt: asIso(job.updatedAt),
      expiresAt: asIso(job.expiresAt),
    },
    milestones: (job.milestones ?? []).map((milestone: Record<string, any>) => ({
      id: milestone.id,
      jobId: milestone.jobId,
      index: milestone.index,
      amount: asString(milestone.amount),
      description: milestone.description ?? null,
      status: milestone.status,
      deadline: asIso(milestone.deadline),
      releasedAt: asIso(milestone.releasedAt),
      releasedAmount: asString(milestone.releasedAmount),
      preResolutionReleasedAmount: asString(milestone.preResolutionReleasedAmount),
      releaseEventIds: milestone.releaseEventIds ?? [],
      // Attachment URLs may contain signed/private links, so only metadata is kept.
      deliverables: (milestone.deliverables ?? []).map((deliverable: Record<string, any>) => ({
        id: deliverable.id,
        milestoneId: deliverable.milestoneId,
        fileName: deliverable.fileName,
        fileSize: deliverable.fileSize ?? null,
        fileType: deliverable.fileType ?? null,
        description: deliverable.description ?? null,
        createdAt: asIso(deliverable.createdAt),
        uploadedById: deliverable.uploadedById,
      })),
    })),
    // Message bodies are free text and may contain PII; keep metadata only.
    messages: (job.messages ?? []).map((message: Record<string, any>) => ({
      id: message.id,
      jobId: message.jobId,
      senderId: message.senderId,
      createdAt: asIso(message.createdAt),
      readAt: asIso(message.readAt),
      body: message.body ? REDACTED : null,
    })),
    proposals: (job.proposals ?? []).map((proposal: Record<string, any>) => ({
      id: proposal.id,
      jobId: proposal.jobId,
      freelancerId: proposal.freelancerId,
      status: proposal.status,
      proposedRate: asString(proposal.proposedRate),
      coverLetter: proposal.coverLetter ? REDACTED : null,
      createdAt: asIso(proposal.createdAt),
      updatedAt: asIso(proposal.updatedAt),
    })),
    disputes: (job.disputes ?? []).map((dispute: Record<string, any>) => ({
      id: dispute.id,
      jobId: dispute.jobId,
      onChainId: asString(dispute.onChainId),
      status: dispute.status,
      reason: dispute.reason ?? null,
      clientShare: asString(dispute.clientShare),
      freelancerShare: asString(dispute.freelancerShare),
      resolvedAt: asIso(dispute.resolvedAt),
      createdAt: asIso(dispute.createdAt),
    })),
    ratings: (job.ratings ?? []).map((rating: Record<string, any>) => ({
      id: rating.id,
      jobId: rating.jobId,
      raterId: rating.raterId,
      rateeId: rating.rateeId,
      score: rating.score,
      comment: rating.comment ? REDACTED : null,
      createdAt: asIso(rating.createdAt),
    })),
    savedBy: (job.savedBy ?? []).map((saved: Record<string, any>) => ({
      id: saved.id,
      userId: saved.userId,
      createdAt: asIso(saved.createdAt),
    })),
    chainEvents: chainEvents.map((event: Record<string, any>) => ({
      id: event.id,
      escrowId: asString(event.escrowId),
      action: event.action,
      amount: asString(event.amount),
      asset: event.asset ?? null,
      txHash: event.txHash ?? null,
      ledger: event.ledger,
      createdAt: asIso(event.createdAt),
    })),
    archivedAt: now.toISOString(),
  };
}

const ARCHIVE_JOB_INCLUDE = {
  milestones: {
    include: {
      deliverables: true,
    },
  },
  messages: true,
  proposals: true,
  disputes: true,
  ratings: true,
  savedBy: true,
} as const;

/**
 * Soft-archive completed/refunded jobs older than `retentionDays`.
 *
 * Idempotent: already archived jobs (`archivedAt` set) are skipped, and the
 * archive row is upserted on `originalId`. Each job is claimed and archived in
 * one retryable transaction. No rows are hard-deleted.
 */
export async function archiveHistoricalJobs(
  options: ArchiveOptions = {},
  client?: PrismaClient,
): Promise<ArchiveResult> {
  const prisma = client ?? new PrismaClient();
  const retentionDays = options.retentionDays ?? 365;
  const batchSize = Math.max(1, options.batchSize ?? 50);
  const dryRun = options.dryRun ?? false;
  const now = options.now ?? new Date();
  const maxBatches = Math.max(1, options.maxBatches ?? 100);
  const cutoffDate = new Date(now.getTime() - retentionDays * MS_PER_DAY);

  // Validate the export key up front so a misconfigured run fails before it
  // mutates any job state.
  let encryptionKeyRaw: string | null = null;
  if (options.exportDir && !dryRun) {
    encryptionKeyRaw = options.encryptionKey ?? process.env.ARCHIVE_ENCRYPTION_KEY ?? "";
    parseArchiveEncryptionKey(encryptionKeyRaw);
  }

  const result: ArchiveResult = {
    eligibleCount: 0,
    archivedCount: 0,
    skippedCount: 0,
    errorCount: 0,
    exportedCount: 0,
    dryRun,
    cutoffDate,
    errors: [],
  };

  const seen = new Set<string>();
  for (let batch = 0; batch < maxBatches; batch++) {
    const eligibleJobs = await prisma.job.findMany({
      where: {
        status: { in: ["COMPLETED", "REFUNDED"] },
        updatedAt: { lte: cutoffDate },
        archivedAt: null,
      },
      take: batchSize,
      orderBy: { updatedAt: "asc" },
      include: ARCHIVE_JOB_INCLUDE,
    });

    const newJobs = eligibleJobs.filter((job: any) => !seen.has(job.id));
    result.eligibleCount += newJobs.length;
    if (dryRun) break;
    if (newJobs.length === 0) break;

    for (const job of newJobs as Array<Record<string, any>>) {
      seen.add(job.id);
      try {
        const chainEvents = job.escrowId
          ? await prisma.chainEvent.findMany({ where: { escrowId: job.escrowId } })
          : [];
        const snapshot = buildArchiveSnapshot(job, chainEvents as Array<Record<string, any>>, now);

        const archived = await withTransactionRetry(async () =>
          prisma.$transaction(async (tx: Prisma.TransactionClient) => {
            // Claim atomically: a concurrent worker or a job archived between
            // the read and the transaction is skipped instead of duplicated.
            const claimed = await tx.job.updateMany({
              where: { id: job.id, archivedAt: null },
              data: { archivedAt: now },
            });
            if (claimed.count === 0) return false;

            await tx.archivedJob.upsert({
              where: { originalId: job.id },
              create: {
                originalId: job.id,
                escrowId: job.escrowId ?? null,
                clientId: job.clientId,
                freelancerId: job.freelancerId ?? null,
                title: job.title,
                description: job.description,
                asset: job.asset,
                totalAmount: job.totalAmount ?? null,
                status: job.status,
                isVerified: job.isVerified,
                tags: job.tags ?? [],
                jobCreatedAt: job.createdAt,
                jobUpdatedAt: job.updatedAt,
                archivedAt: now,
                archiveData: snapshot as unknown as Prisma.InputJsonValue,
              },
              update: {
                archiveData: snapshot as unknown as Prisma.InputJsonValue,
                archivedAt: now,
              },
            });
            return true;
          }),
        );

        if (!archived) {
          result.skippedCount += 1;
          continue;
        }

        result.archivedCount += 1;
        if (options.exportDir && encryptionKeyRaw) {
          await writeEncryptedArchiveExport(
            options.exportDir,
            job.id,
            snapshot,
            encryptionKeyRaw,
          );
          result.exportedCount += 1;
        }
      } catch (err) {
        result.errorCount += 1;
        result.errors.push({
          jobId: job.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (newJobs.length < batchSize) break;
  }

  return result;
}

// ---------------------------------------------------------------------------
// Read / restore / export paths
// ---------------------------------------------------------------------------

export interface ArchivedJobSummary {
  id: string;
  originalId: string;
  escrowId: string | null;
  clientId: string;
  freelancerId: string | null;
  title: string;
  description: string;
  asset: string;
  totalAmount: string | null;
  status: string;
  isVerified: boolean;
  tags: string[];
  jobCreatedAt: string | null;
  jobUpdatedAt: string | null;
  archivedAt: string | null;
}

export function toArchivedJobSummary(row: Record<string, any>): ArchivedJobSummary {
  return {
    id: row.id,
    originalId: row.originalId,
    escrowId: asString(row.escrowId),
    clientId: row.clientId,
    freelancerId: row.freelancerId ?? null,
    title: row.title,
    description: row.description,
    asset: row.asset,
    totalAmount: asString(row.totalAmount),
    status: row.status,
    isVerified: Boolean(row.isVerified),
    tags: row.tags ?? [],
    jobCreatedAt: asIso(row.jobCreatedAt),
    jobUpdatedAt: asIso(row.jobUpdatedAt),
    archivedAt: asIso(row.archivedAt),
  };
}

export interface ListArchivedJobsOptions {
  limit?: number;
  offset?: number;
  status?: string;
  clientId?: string;
  freelancerId?: string;
}

export async function listArchivedJobs(
  options: ListArchivedJobsOptions = {},
  client?: PrismaClient,
): Promise<{ data: ArchivedJobSummary[]; total: number; limit: number; offset: number }> {
  const prisma = client ?? new PrismaClient();
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const offset = Math.max(options.offset ?? 0, 0);
  const where: Record<string, unknown> = {};
  if (options.status) where.status = options.status;
  if (options.clientId) where.clientId = options.clientId;
  if (options.freelancerId) where.freelancerId = options.freelancerId;

  const [rows, total] = await Promise.all([
    prisma.archivedJob.findMany({
      where,
      orderBy: { archivedAt: "desc" },
      skip: offset,
      take: limit,
    }),
    prisma.archivedJob.count({ where }),
  ]);
  return {
    data: (rows as Array<Record<string, any>>).map(toArchivedJobSummary),
    total,
    limit,
    offset,
  };
}

export async function getArchivedJob(
  originalId: string,
  client?: PrismaClient,
): Promise<(ArchivedJobSummary & { archiveData: unknown }) | null> {
  const prisma = client ?? new PrismaClient();
  const row = await prisma.archivedJob.findUnique({ where: { originalId } });
  if (!row) return null;
  const record = row as Record<string, any>;
  return {
    ...toArchivedJobSummary(record),
    archiveData: record.archiveData ?? null,
  };
}

export interface RestoreResult {
  restored: boolean;
  jobId: string;
  reason?: "not-archived" | "missing-job-row";
}

/**
 * Restore a soft-archived job: clears `Job.archivedAt` and removes the archive
 * row in one retryable transaction. The live relational graph (including
 * ratings) was never deleted, so this is a complete round-trip.
 */
export async function restoreArchivedJob(
  originalId: string,
  _options: { now?: Date } = {},
  client?: PrismaClient,
): Promise<RestoreResult> {
  const prisma = client ?? new PrismaClient();
  return withTransactionRetry(async () =>
    prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const archive = await tx.archivedJob.findUnique({ where: { originalId } });
      if (!archive) {
        return { restored: false, jobId: originalId, reason: "not-archived" as const };
      }
      const job = await tx.job.findUnique({
        where: { id: originalId },
        select: { id: true },
      });
      if (!job) {
        return { restored: false, jobId: originalId, reason: "missing-job-row" as const };
      }
      await tx.job.updateMany({
        where: { id: originalId, archivedAt: { not: null } },
        data: { archivedAt: null },
      });
      await tx.archivedJob.delete({ where: { originalId } });
      return { restored: true, jobId: originalId };
    }),
  );
}

/** Encrypt and write one archived job's snapshot to disk (operator export path). */
export async function exportArchivedJob(
  originalId: string,
  exportDir: string,
  encryptionKey: string,
  client?: PrismaClient,
): Promise<string> {
  const archived = await getArchivedJob(originalId, client);
  if (!archived) {
    throw new Error(`Archived job not found: ${originalId}`);
  }
  return writeEncryptedArchiveExport(exportDir, originalId, archived.archiveData, encryptionKey);
}

// ---------------------------------------------------------------------------
// Scheduled archival worker
// ---------------------------------------------------------------------------

export interface ArchiveJobOptions extends ArchiveOptions {
  /** Sweep interval in ms. `0` (or less) disables the worker. */
  intervalMs?: number;
  /** Leader check for multi-replica deployments. A false result skips the run. */
  isLeader?: () => boolean | Promise<boolean>;
  client?: PrismaClient;
  log?: (message: string) => void;
  errorLog?: (message: string, error?: unknown) => void;
}

export interface ArchiveJob {
  runOnce: () => Promise<ArchiveResult | null>;
  stop: () => void;
}

/**
 * Start the periodic archival worker. A run never overlaps the previous one;
 * failures are logged rather than thrown. `intervalMs <= 0` disables it.
 */
export function startArchiveJob(options: ArchiveJobOptions): ArchiveJob {
  const {
    intervalMs = 0,
    isLeader,
    client,
    log = (message: string) => console.log(message),
    errorLog = (message: string, error?: unknown) =>
      error === undefined ? console.error(message) : console.error(message, error),
    ...archiveOptions
  } = options;

  let running = false;
  const runOnce = async (): Promise<ArchiveResult | null> => {
    if (running) return null;
    running = true;
    try {
      if (isLeader && !(await isLeader())) return null;
      const result = await archiveHistoricalJobs(archiveOptions, client);
      if (
        result.eligibleCount > 0 ||
        result.archivedCount > 0 ||
        result.errorCount > 0 ||
        result.dryRun
      ) {
        log(
          `[archive] eligible=${result.eligibleCount} archived=${result.archivedCount} ` +
            `skipped=${result.skippedCount} exported=${result.exportedCount} ` +
            `errors=${result.errorCount} dryRun=${result.dryRun}`,
        );
      }
      return result;
    } catch (err) {
      errorLog("[archive] scheduled archival run failed", err);
      return null;
    } finally {
      running = false;
    }
  };

  if (intervalMs <= 0) {
    return { runOnce, stop: () => undefined };
  }

  void runOnce();
  const timer = setInterval(() => void runOnce(), intervalMs);
  timer.unref?.();
  return { runOnce, stop: () => clearInterval(timer) };
}

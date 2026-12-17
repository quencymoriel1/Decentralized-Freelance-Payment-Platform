/**
 * scripts/archive_historical_jobs.ts
 *
 * Operator CLI for soft archival of completed and refunded jobs (issues #272,
 * #553). Archival marks jobs with `archivedAt` and stores an auditable,
 * PII-minimized snapshot; it never hard-deletes jobs, ratings or relations.
 *
 * Usage:
 *   npx tsx scripts/archive_historical_jobs.ts [options]
 *
 * Options:
 *   --retention-days <number>   Retention threshold in days (default: 365)
 *   --batch-size <number>       Jobs processed per batch (default: 50)
 *   --max-batches <number>      Maximum batches per run (default: 100)
 *   --dry-run                   Report eligible jobs without modifying DB
 *   --export-dir <dir>          Write encrypted snapshots (needs ARCHIVE_ENCRYPTION_KEY)
 *   --list                      List archived jobs (optionally --limit)
 *   --limit <number>            Limit for --list (default: 50)
 *   --show <jobId>              Print one archived snapshot (redacted metadata)
 *   --restore <jobId>           Restore an archived job to active listings
 *   --export <jobId>            Encrypt and export one archived snapshot to --export-dir
 */

import "dotenv/config";
import { createPrismaClient } from "../backend/src/db";
import {
  archiveHistoricalJobs,
  exportArchivedJob,
  getArchivedJob,
  listArchivedJobs,
  restoreArchivedJob,
  type ArchiveOptions,
  type ArchiveResult,
} from "../backend/src/lib/archiver";

export { archiveHistoricalJobs, type ArchiveOptions, type ArchiveResult };

function optionValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  return args[index + 1];
}

// CLI runner
if (require.main === module || (typeof process !== "undefined" && process.argv[1]?.endsWith("archive_historical_jobs.ts"))) {
  const args = process.argv.slice(2);
  const options: ArchiveOptions = {};
  const retention = optionValue(args, "--retention-days");
  const batch = optionValue(args, "--batch-size");
  const maxBatches = optionValue(args, "--max-batches");
  if (retention) options.retentionDays = Number.parseInt(retention, 10);
  if (batch) options.batchSize = Number.parseInt(batch, 10);
  if (maxBatches) options.maxBatches = Number.parseInt(maxBatches, 10);
  if (args.includes("--dry-run")) options.dryRun = true;
  const exportDir = optionValue(args, "--export-dir");
  if (exportDir) options.exportDir = exportDir;
  if (process.env.ARCHIVE_ENCRYPTION_KEY) {
    options.encryptionKey = process.env.ARCHIVE_ENCRYPTION_KEY;
  }

  const prisma = createPrismaClient();
  const restoreId = optionValue(args, "--restore");
  const showId = optionValue(args, "--show");
  const exportId = optionValue(args, "--export");
  const listLimit = optionValue(args, "--limit");

  const run = async (): Promise<void> => {
    if (restoreId) {
      const restored = await restoreArchivedJob(restoreId, {}, prisma);
      console.log(JSON.stringify(restored, null, 2));
      if (!restored.restored) process.exitCode = 1;
      return;
    }
    if (showId) {
      const archived = await getArchivedJob(showId, prisma);
      if (!archived) {
        console.error(`Archived job not found: ${showId}`);
        process.exitCode = 1;
        return;
      }
      console.log(JSON.stringify(archived, null, 2));
      return;
    }
    if (exportId) {
      if (!exportDir) {
        throw new Error("--export requires --export-dir");
      }
      const key = process.env.ARCHIVE_ENCRYPTION_KEY ?? "";
      const filePath = await exportArchivedJob(exportId, exportDir, key, prisma);
      console.log(`Exported encrypted archive to ${filePath}`);
      return;
    }
    if (args.includes("--list")) {
      const listed = await listArchivedJobs(
        { limit: listLimit ? Number.parseInt(listLimit, 10) : undefined },
        prisma,
      );
      console.log(JSON.stringify(listed, null, 2));
      return;
    }

    const result = await archiveHistoricalJobs(options, prisma);
    console.log("=== Historical Job Archival Run Summary ===");
    console.log(`Cutoff Date:    ${result.cutoffDate.toISOString()}`);
    console.log(`Dry Run:        ${result.dryRun}`);
    console.log(`Jobs Eligible:  ${result.eligibleCount}`);
    console.log(`Jobs Archived:  ${result.archivedCount}`);
    console.log(`Jobs Skipped:   ${result.skippedCount}`);
    console.log(`Exports Written:${result.exportedCount}`);
    console.log(`Errors:         ${result.errorCount}`);
    if (result.errors.length > 0) {
      console.error("Encountered errors:", result.errors);
    }
    if (result.errorCount > 0) process.exitCode = 1;
  };

  run()
    .catch((err) => {
      console.error("Fatal error running archival script:", err);
      process.exitCode = 1;
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}

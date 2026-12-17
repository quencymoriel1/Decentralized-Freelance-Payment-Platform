/**
 * cleanup.ts
 *
 * Periodic retention cleanup for time-bounded tables (issues #239, #554).
 *
 * The sweep removes:
 * - `AuthNonce` rows past `expiresAt` (60-second nonces that were never used)
 * - `UserSession` rows past `expiresAt` (sessions that were never logged out)
 * - `EmailVerificationToken` rows past `expiresAt` (unused/expired token secrets)
 * - `WebhookDelivery` rows past their per-status retention window:
 *   `SUCCESS` and `DEAD_LETTER` only. `PENDING_RETRY` rows are never pruned by
 *   this job because the retry worker may still replay them.
 *
 * Deletes run in bounded batches keyed on each table's primary key so a large
 * backlog does not hold one long row lock. The store shapes are narrow
 * interfaces (the same approach as `authNonce.ts`) so the logic is unit
 * testable without a database; Prisma delegates satisfy them structurally.
 */

import { recordCleanupDeletedRows } from "./metrics";

/** Default sweep interval: 15 minutes. */
export const DEFAULT_CLEANUP_INTERVAL_MS = 15 * 60 * 1000;
/** Default maximum rows selected/deleted per batch. */
export const DEFAULT_CLEANUP_BATCH_SIZE = 500;
/** Default retention for successful webhook deliveries: 30 days. */
export const DEFAULT_WEBHOOK_SUCCESS_RETENTION_DAYS = 30;
/** Default retention for dead-lettered webhook deliveries: 90 days. */
export const DEFAULT_WEBHOOK_DEAD_LETTER_RETENTION_DAYS = 90;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface CleanupTargetStore {
  findMany(args: {
    where: Record<string, unknown>;
    select: Record<string, boolean>;
    take: number;
    orderBy?: Record<string, unknown>;
  }): Promise<Array<Record<string, unknown>>>;
  deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>;
}

export interface CleanupStores {
  authNonce: CleanupTargetStore;
  userSession: CleanupTargetStore;
  emailVerificationToken: CleanupTargetStore;
  webhookDelivery: CleanupTargetStore;
}

export interface CleanupOptions {
  now?: Date;
  batchSize?: number;
  webhookSuccessRetentionDays?: number;
  webhookDeadLetterRetentionDays?: number;
  /** Safety cap per target; omitted means drain every matching batch. */
  maxBatchesPerTarget?: number;
}

export interface CleanupResult {
  nonces: number;
  sessions: number;
  verificationTokens: number;
  webhookSuccess: number;
  webhookDeadLetters: number;
}

async function deleteInBatches(
  store: CleanupTargetStore,
  where: Record<string, unknown>,
  keyField: string,
  batchSize: number,
  maxBatches: number,
): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const rows = await store.findMany({
      where,
      select: { [keyField]: true },
      take: batchSize,
      orderBy: { [keyField]: "asc" },
    });
    if (rows.length === 0) break;

    const keys = rows
      .map((row) => row[keyField])
      .filter((value): value is string => typeof value === "string");
    if (keys.length === 0) break;

    const { count } = await store.deleteMany({ where: { [keyField]: { in: keys } } });
    total += count;
    if (rows.length < batchSize || count === 0) break;
  }
  return total;
}

/**
 * Run one retention sweep. Each target is independent: one failing does not
 * stop the others. Every target settles before the first failure is rethrown,
 * and metrics are recorded for the targets that did complete.
 */
export async function cleanupExpiredAuthRows(
  stores: CleanupStores,
  now: Date = new Date(),
  options: CleanupOptions = {},
): Promise<CleanupResult> {
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_CLEANUP_BATCH_SIZE);
  const maxBatches = Math.max(1, options.maxBatchesPerTarget ?? Number.MAX_SAFE_INTEGER);
  const successDays = Math.max(
    0,
    options.webhookSuccessRetentionDays ?? DEFAULT_WEBHOOK_SUCCESS_RETENTION_DAYS,
  );
  const deadLetterDays = Math.max(
    0,
    options.webhookDeadLetterRetentionDays ?? DEFAULT_WEBHOOK_DEAD_LETTER_RETENTION_DAYS,
  );
  const successCutoff = new Date(now.getTime() - successDays * MS_PER_DAY);
  const deadLetterCutoff = new Date(now.getTime() - deadLetterDays * MS_PER_DAY);

  const targets = {
    nonces: deleteInBatches(
      stores.authNonce,
      { expiresAt: { lt: now } },
      "address",
      batchSize,
      maxBatches,
    ),
    sessions: deleteInBatches(
      stores.userSession,
      { expiresAt: { lt: now } },
      "id",
      batchSize,
      maxBatches,
    ),
    verificationTokens: deleteInBatches(
      stores.emailVerificationToken,
      { expiresAt: { lt: now } },
      "id",
      batchSize,
      maxBatches,
    ),
    webhookSuccess: deleteInBatches(
      stores.webhookDelivery,
      { status: "SUCCESS", updatedAt: { lt: successCutoff } },
      "id",
      batchSize,
      maxBatches,
    ),
    webhookDeadLetters: deleteInBatches(
      stores.webhookDelivery,
      { status: "DEAD_LETTER", updatedAt: { lt: deadLetterCutoff } },
      "id",
      batchSize,
      maxBatches,
    ),
  };

  const entries = Object.entries(targets) as Array<
    [keyof CleanupResult, Promise<number>]
  >;
  const settled = await Promise.allSettled(entries.map(([, promise]) => promise));

  const result: CleanupResult = {
    nonces: 0,
    sessions: 0,
    verificationTokens: 0,
    webhookSuccess: 0,
    webhookDeadLetters: 0,
  };

  let firstError: unknown = null;
  settled.forEach((outcome, index) => {
    const [name] = entries[index];
    if (outcome.status === "fulfilled") {
      result[name] = outcome.value;
    } else if (firstError === null) {
      firstError = outcome.reason;
    }
  });

  const metricTarget: Record<keyof CleanupResult, string> = {
    nonces: "auth_nonce",
    sessions: "user_session",
    verificationTokens: "email_verification_token",
    webhookSuccess: "webhook_delivery_success",
    webhookDeadLetters: "webhook_delivery_dead_letter",
  };
  for (const key of Object.keys(result) as Array<keyof CleanupResult>) {
    recordCleanupDeletedRows(metricTarget[key], result[key]);
  }

  if (firstError !== null) throw firstError;
  return result;
}

export interface CleanupJobOptions {
  stores: CleanupStores;
  /** Sweep interval in ms. `0` (or less) disables the job. */
  intervalMs?: number;
  batchSize?: number;
  webhookSuccessRetentionDays?: number;
  webhookDeadLetterRetentionDays?: number;
  /** Leader check for multi-replica deployments. A false result skips the sweep. */
  isLeader?: () => boolean | Promise<boolean>;
  log?: (message: string) => void;
  errorLog?: (message: string, error?: unknown) => void;
}

export interface CleanupJob {
  /** Run one sweep now (also used for the initial sweep at startup). */
  runOnce: () => Promise<CleanupResult | null>;
  /** Stop the timer. Safe to call more than once. */
  stop: () => void;
}

function cleanupTotal(result: CleanupResult): number {
  return (
    result.nonces +
    result.sessions +
    result.verificationTokens +
    result.webhookSuccess +
    result.webhookDeadLetters
  );
}

/**
 * Start the periodic cleanup. A sweep never overlaps the previous one, and a
 * failed sweep is logged rather than thrown: cleanup is housekeeping and must
 * not take the API down. A non-leader replica skips its turn so two instances
 * do not duplicate work. The timer is `unref`'d so it never keeps the process
 * alive on its own.
 */
export function startCleanupJob(options: CleanupJobOptions): CleanupJob {
  const { stores, intervalMs = DEFAULT_CLEANUP_INTERVAL_MS } = options;
  const log = options.log ?? ((message: string) => console.log(message));
  const errorLog =
    options.errorLog ??
    ((message: string, error?: unknown) =>
      error === undefined ? console.error(message) : console.error(message, error));

  let running = false;

  const runOnce = async (): Promise<CleanupResult | null> => {
    if (running) return null;
    running = true;
    try {
      if (options.isLeader && !(await options.isLeader())) {
        return null;
      }
      const result = await cleanupExpiredAuthRows(stores, new Date(), {
        batchSize: options.batchSize,
        webhookSuccessRetentionDays: options.webhookSuccessRetentionDays,
        webhookDeadLetterRetentionDays: options.webhookDeadLetterRetentionDays,
      });
      if (cleanupTotal(result) > 0) {
        log(
          `[cleanup] removed ${result.nonces} nonce(s), ${result.sessions} session(s), ` +
            `${result.verificationTokens} verification token(s), ` +
            `${result.webhookSuccess} successful webhook delivery row(s), ` +
            `${result.webhookDeadLetters} dead-letter webhook delivery row(s)`,
        );
      }
      return result;
    } catch (err) {
      errorLog("[cleanup] failed to remove expired rows", err);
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

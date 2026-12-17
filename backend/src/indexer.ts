/**
 * indexer.ts
 *
 * Polls Soroban RPC for contract events emitted by the escrow, dispute, and
 * reputation contracts, then syncs state into PostgreSQL.
 *
 * This keeps the DB in sync without requiring the frontend to call /sync
 * endpoints manually after every transaction.
 *
 * The first poll does not start at ledger 1 — the RPC only retains a rolling
 * window of history, so a fresh cursor starts just behind the chain tip (see
 * `resolveStartLedger`).
 *
 * Events handled (see docs/EVENTS.md):
 *   escrow     — created, funded, milestones_updated, milestone_released,
 *                milestone_reclaimed, cancelled, dispute_opened, resolved,
 *                refunded, dispute_contract_updated (recognized; no job state
 *                to update)
 *   dispute    — raised, approved, dispute_resolved
 *   reputation — rated
 *
 * Almost every event carries its `escrow_id` in `topic[1]` rather than in the
 * data map; `decodeEventFields` merges the two so a handler always sees it (see
 * the doc comment on its `EVENT_TOPIC_FIELDS`).
 *
 * Dispute record semantics (see docs/DISPUTES.md):
 *   - `dispute_opened` only marks the job DISPUTED. There is no Dispute row yet:
 *     the on-chain dispute has no id or reason until `dispute.raise`, so the row
 *     is created when `raised` is indexed. A job is therefore DISPUTED with an
 *     empty `disputes[]` between the two transactions — by design.
 *   - `refunded` is terminal, so it also closes any open dispute for the escrow
 *     (RAISED/UNDER_REVIEW → REFUNDED). Without that, a refunded job would keep
 *     reporting a live dispute forever, because no later event touches it.
 *   - `resolved` sets both the job (COMPLETED) and its dispute (RESOLVED);
 *     `REFUNDED` and `RESOLVED` are the two terminal dispute states.
 *
 * Contributor Notes:
 * - Every recognised event is also stored verbatim in ChainEvent (issue #72) so
 *   a per-user history and an escrow receipt can link to the transaction that
 *   emitted it; the state handlers below are unaffected by that write, which is
 *   best-effort.
 * - The cursor (last scanned ledger) is persisted in IndexerCursor, so the
 *   indexer resumes after a restart and does not reprocess applied ledgers.
 * - Unknown events are ignored; a failed event is logged and recorded in
 *   IndexerDeadLetter so it cannot block the rest of the batch *or* vanish.
 *   Because the cursor still advances, a dead letter is a permanent record of
 *   state that is missing from the DB — query it after the fact:
 *     SELECT * FROM "IndexerDeadLetter" ORDER BY "lastSeenAt" DESC;
 *   Re-run the affected event by hand once the bug is fixed, then delete the row.
 */

import type { PrismaClient } from "@prisma/client";
import { SorobanRpc, xdr } from "@stellar/stellar-sdk";
import type { DisputeStatus, JobStatus, MilestoneStatus, NotificationType } from "@prisma/client";
import { config } from "./config";
import { prisma } from "./db";
import { checkConfiguredContractIds, type ContractIdName } from "./lib/contractFreshness";
import { ASSETS, formatAmount, fromBaseUnits, toBaseUnits } from "./lib/assets";
import { FUNDED_JOB_STATUS } from "./lib/jobStatus";
import {
  KNOWN_EVENTS,
  decodeEventFields,
  decodeEventName,
  eventEscrowId,
  type ContractEventLike,
} from "./lib/events";
import {
  notifyEscrowRefunded,
  maskAddresses,
} from "./lib/notifications";
import { invalidateFreelancerDirectory } from "./lib/cache";
import { enqueueWebhookEvent } from "./lib/webhooks";
import {
  checkIndexerLagAlert,
  checkRetentionWindowAlert,
  checkSloAlerts,
  type RetentionGapInfo,
} from "./lib/alerts";
import { IndexerLeaseManager, createPrismaLeaseStore } from "./lib/indexerLease";
import {
  buildApprovalProgress,
  mapChainDisputeStatus,
} from "./lib/disputeStatus";
import { getSloSample } from "./lib/slo";

/** Re-exported for callers (and tests) that work with raw contract events. */
export type { ContractEventLike } from "./lib/events";

const CURSOR_ID = "main";
export const EVENT_PAGE_LIMIT = 100;

/** Longest error message persisted to IndexerDeadLetter.error. */
const MAX_ERROR_LENGTH = 500;

/**
 * Soroban RPC only serves a rolling window of ledgers (~7 days; the testnet RPC
 * reports roughly 120,960), so `startLedger` outside it is rejected outright
 * with `startLedger must be within the ledger range`. Two cases have to be kept
 * inside the window: a fresh cursor of 0, and a cursor older than the window
 * (the indexer was down for longer than the RPC retains history).
 */
export const RPC_LEDGER_WINDOW = 120_960;

/**
 * Where a fresh indexer starts. It cannot backfill from genesis, so it begins
 * just behind the chain tip and picks up events emitted before its first boot.
 */
const FIRST_RUN_LOOKBACK_LEDGERS = 100;

const CONTRACT_IDS = [
  config.ESCROW_CONTRACT_ID,
  config.DISPUTE_CONTRACT_ID,
  config.REPUTATION_CONTRACT_ID,
].filter(Boolean);

/** The contracts the indexer is expected to follow, for a partial-config check. */
const INDEXED_CONTRACTS: ContractIdName[] = ["escrow", "dispute", "reputation"];

/**
 * One `getEvents` filter covering every contract the indexer follows.
 *
 * The RPC accepts several filters per request, but they are OR-ed and each one
 * counts against the node's per-request filter cap. Emitting one filter per
 * contract turned a single logical poll into a fan-out that grew with every
 * contract added (and would eventually hit that cap), while one filter with all
 * contract ids keeps the poll to one request — the lowest number of RPC round
 * trips for a three-contract deployment (issue #292).
 *
 * Duplicates are removed because a repeated id adds no events, only a longer
 * filter, and an empty list returns no filter at all so callers can skip the
 * request entirely.
 */
export function buildEventFilters(contractIds: readonly string[]): SorobanRpc.Api.EventFilter[] {
  const unique = [...new Set(contractIds.filter((id) => id.length > 0))];
  return unique.length > 0 ? [{ type: "contract", contractIds: unique }] : [];
}

const rpcServer = new SorobanRpc.Server(
  config.SOROBAN_RPC_URL || "https://soroban-testnet.stellar.org",
  { allowHttp: config.SOROBAN_RPC_URL ? config.SOROBAN_RPC_URL.startsWith("http://") : false },
);

/**
 * The most recent chain tip seen in a `getEvents` response.
 *
 * `resolveStartLedger` only needs a tip to keep `startLedger` inside the RPC's
 * retention window, and every event response already reports the tip it was
 * observed at. Re-asking with `getLatestLedger` on every poll doubles the RPC
 * requests per tick for a value the previous response just supplied; this
 * caches it and falls back to `getLatestLedger` only for the first poll after a
 * start (or restart), when there is no event response yet. A tip one interval
 * old is always sufficient: the cursor advances from the same response.
 */
let cachedChainTip: number | null = null;

/** Minimal surface of `SorobanRpc.Server` the indexer needs (for testing). */
export interface SorobanEventSource {
  getEvents(request: {
    startLedger?: number;
    filters: SorobanRpc.Api.EventFilter[];
    limit?: number;
    cursor?: string;
  }): Promise<{ events: ContractEventLike[]; latestLedger: number }>;
  /**
   * Chain tip, used to keep `startLedger` inside the RPC's retention window.
   * Optional so tests and other callers can supply just `getEvents`.
   */
  getLatestLedger?(): Promise<number>;
}

/** Persisted indexer cursor. */
export interface CursorStore {
  get(): Promise<number>;
  set(ledger: number): Promise<void>;
  /** Record the event that blocks cursor advancement (#504). */
  markFailed?(event: ContractEventLike, error: unknown): Promise<void>;
  /** Clear failure metadata after a poll processes everything safely. */
  clearFailed?(): Promise<void>;
}

/**
 * The slice of Prisma the event handlers write through.
 *
 * Handlers receive this instead of closing over the module-level client, so a
 * test can drive a whole event sequence against an in-memory fake and assert the
 * resulting job / milestone / dispute rows without a database.
 */
export interface IndexerStore {
  job: Pick<PrismaClient["job"], "findUnique" | "update" | "updateMany">;
  milestone: Pick<PrismaClient["milestone"], "update" | "updateMany">;
  dispute: Pick<PrismaClient["dispute"], "updateMany" | "upsert"> & {
    findFirst?(args: any): Promise<any>;
    findUnique?(args: any): Promise<any>;
    findMany?(args: any): Promise<any>;
    update?(args: any): Promise<any>;
  };
  /** Rating slice, shaped like `RatedStores` so `applyRatedEvent` accepts it. */
  user: RatedStores["user"];
  rating: RatedStores["rating"];
  chainEvent?: Pick<PrismaClient["chainEvent"], "upsert">;
  webhookSubscription?: Pick<PrismaClient["webhookSubscription"], "findMany">;
  // Optional newer models so narrow test fakes remain valid (#501-#504).
  disputeConfigState?: {
    findUnique?(args: any): Promise<any>;
    upsert?(args: any): Promise<any>;
    update?(args: any): Promise<any>;
  };
  configEvent?: {
    upsert?(args: any): Promise<any>;
    create?(args: any): Promise<any>;
  };
  disputeApproval?: {
    upsert?(args: any): Promise<any>;
    create?(args: any): Promise<any>;
    deleteMany?(args: any): Promise<any>;
  };
  disputeFindMany?: (...args: any[]) => Promise<any>;
  milestoneRelease?: {
    upsert?(args: any): Promise<any>;
    create?(args: any): Promise<any>;
  };
  indexerProcessedEvent?: {
    findUnique?(args: any): Promise<any>;
    upsert?(args: any): Promise<any>;
    create?(args: any): Promise<any>;
  };
  notification?: Pick<PrismaClient["notification"], "create"> & {
    findUnique?(args: any): Promise<any>;
  };
}

export function startIndexer() {
  // A new indexer instance must not trust a tip cached by a previous run: the
  // chain may have advanced while this process was not the one polling.
  cachedChainTip = null;

  // Contract ids change on every deploy, so compare the configured ones with
  // the last deploy record before doing anything else. Stale-but-non-empty ids
  // used to leave the indexer polling the superseded contracts with no warning
  // at all; this turns that silent misconfiguration into a loud log line.
  checkConfiguredContractIds({
    escrow: config.ESCROW_CONTRACT_ID,
    dispute: config.DISPUTE_CONTRACT_ID,
    reputation: config.REPUTATION_CONTRACT_ID,
  });

  if (CONTRACT_IDS.length === 0) {
    console.warn("[indexer] No contract IDs configured — skipping.");
    return { stop: async () => {} };
  }

  if (CONTRACT_IDS.length < INDEXED_CONTRACTS.length) {
    console.warn(
      `[indexer] Only ${CONTRACT_IDS.length}/${INDEXED_CONTRACTS.length} contract IDs ` +
        "configured — events from the unconfigured contract(s) will not be indexed.",
    );
  }

  console.log("[indexer] Starting, polling every", config.INDEXER_POLL_INTERVAL_MS, "ms");

  let stopped = false;
  // The poll currently running, if any; `stop()` awaits it.
  let inFlight: Promise<void> | null = null;

  // Leader election per network/contract (#504). `IndexerLeaseManager` reports
  // leadership unconditionally when the lease model is unavailable (narrow
  // unit-test mocks), preserving the single-process behaviour.
  const leaseManager = new IndexerLeaseManager({
    store: createPrismaLeaseStore(prisma),
    network: config.STELLAR_NETWORK,
    contractIds: CONTRACT_IDS,
    ttlMs: config.INDEXER_LEASE_TTL_MS,
    heartbeatMs: Math.min(config.INDEXER_LEASE_HEARTBEAT_MS, Math.max(250, Math.floor(config.INDEXER_LEASE_TTL_MS / 2))),
    log: (message) => console.warn(message),
  });

  const tick = () => {
    // `poll()` catches its own errors, so this only guards against overlap:
    // one poll at a time keeps two writers off the same cursor row.
    if (stopped || inFlight) return;
    if (leaseManager.usesLease && !leaseManager.isLeader) return;
    inFlight = poll().finally(() => {
      inFlight = null;
    });
  };

  if (leaseManager.usesLease) {
    leaseManager.start();
    void leaseManager.acquire().then((isLeader) => {
      if (isLeader) tick();
    });
  } else {
    tick();
  }
  const timer = setInterval(tick, config.INDEXER_POLL_INTERVAL_MS);
  const retryWorker = startDeadLetterRetryWorker();

  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await Promise.all([inFlight, leaseManager.stop(), retryWorker.stop()]);
    },
  };
}

async function poll() {
  try {
    const row = await prisma.indexerCursor.upsert({
      where: { id: CURSOR_ID },
      create: { id: CURSOR_ID, lastLedger: 0 },
      update: {},
    });

    let failedMeta: { eventId: string; ledger: number; error: string } | null = null;
    const cursor: CursorStore = {
      get: async () => row.lastLedger,
      set: async (ledger) => {
        await prisma.indexerCursor.update({
          where: { id: CURSOR_ID },
          data: {
            lastLedger: ledger,
            lastSafeLedger: failedMeta ? Math.min(ledger, failedMeta.ledger - 1) : ledger,
            ...(failedMeta
              ? {
                  failedEventId: failedMeta.eventId,
                  failedLedger: failedMeta.ledger,
                  lastError: failedMeta.error,
                }
              : { failedEventId: null, failedLedger: null, lastError: null }),
          },
        });
      },
      markFailed: async (event, error) => {
        failedMeta = {
          eventId: deadLetterKey(event),
          ledger: event.ledger,
          error: (error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_LENGTH),
        };
      },
      clearFailed: async () => {
        failedMeta = null;
      },
    };

    const source: SorobanEventSource = {
      getEvents: async (request) => {
        const response = await rpcServer.getEvents(request);
        cachedChainTip = Math.max(cachedChainTip ?? 0, response.latestLedger);
        return response;
      },
      getLatestLedger: async () => {
        if (cachedChainTip !== null) return cachedChainTip;
        cachedChainTip = (await rpcServer.getLatestLedger()).sequence;
        return cachedChainTip;
      },
    };

    await processContractEvents(source, cursor, CONTRACT_IDS);

    try {
      // The event response just reported the chain tip at this poll, so the lag
      // check reads it from there instead of spending a second RPC request on
      // `getLatestLedger` (issue #292). The fallback keeps the check working if
      // no event response was produced.
      await checkIndexerLagAlert({
        latestLedger: cachedChainTip ?? undefined,
        rpcServer,
      });
      await checkSloAlerts({ sample: getSloSample() });
    } catch (alertErr) {
      console.error("[indexer] Alert check error:", alertErr);
    }
  } catch (err) {
    console.error("[indexer] Poll error:", err);
  }
}

/**
 * Pick the ledger to scan from.
 *
 * A cursor of 0 means "never run": starting at ledger 1 makes the RPC reject
 * every poll because the ledger is older than it retains, which is exactly the
 * failure that leaves a fresh deployment with an indexer that logs forever and
 * never syncs.
 */
export async function resolveStartLedger(
  source: SorobanEventSource,
  cursorLedger: number,
): Promise<number> {
  const latest = await chainTip(source);
  if (latest === null) return cursorLedger + 1; // no tip available; trust the cursor

  if (cursorLedger === 0) {
    return Math.max(1, latest - FIRST_RUN_LOOKBACK_LEDGERS);
  }

  const earliest = latest - RPC_LEDGER_WINDOW + 1;
  const start = cursorLedger + 1;
  if (start < earliest) {
    console.warn(
      `[indexer] cursor at ledger ${cursorLedger} is older than the RPC window; ` +
        `skipping to ${earliest}. Events between the two are no longer retrievable.`,
    );
    return earliest;
  }
  return start;
}

/** Chain tip, or null when the source cannot report one or the call fails. */
async function chainTip(source: SorobanEventSource): Promise<number | null> {
  if (!source.getLatestLedger) return null;
  try {
    return await source.getLatestLedger();
  } catch (err) {
    // Falling back to the cursor beats skipping a poll entirely.
    console.error("[indexer] could not read the chain tip", err);
    return null;
  }
}

/**
 * Fetch and process events for the given contracts, then advance the cursor.
 *
 * `dispatch` and `onError` are injectable so the cursor/decoding/dead-letter
 * logic is testable without a chain or database.
 */
export interface RetentionGap {
  cursorLedger: number;
  earliestAvailableLedger: number;
  latestLedger: number;
  gapLedgers: number;
}

/** Detect that the cursor fell behind the RPC's rolling event window (#504). */
export function getRetentionGap(
  cursorLedger: number,
  latestLedger: number,
  window: number = RPC_LEDGER_WINDOW,
): RetentionGap | null {
  if (cursorLedger <= 0) return null;
  const earliestAvailableLedger = Math.max(1, latestLedger - window + 1);
  const nextDesired = cursorLedger + 1;
  if (nextDesired >= earliestAvailableLedger) return null;
  return {
    cursorLedger,
    earliestAvailableLedger,
    latestLedger,
    gapLedgers: earliestAvailableLedger - nextDesired,
  };
}

/**
 * Fetch and process events for the given contracts, then advance the cursor.
 *
 * `dispatch` and `onError` are injectable so the cursor/decoding/dead-letter
 * logic is testable without a chain or database.
 *
 * Issue #504: a failed event is dead-lettered and retried, but the cursor is
 * NOT advanced past its ledger. Later events in the batch can still be
 * attempted (their handlers are idempotent), yet on the next poll the replay
 * window starts at the failed event so no state change is silently skipped.
 */
export async function processContractEvents(
  source: SorobanEventSource,
  cursor: CursorStore,
  contractIds: string[],
  dispatch: (event: ContractEventLike) => Promise<void> = dispatchEvent,
  onError: (event: ContractEventLike, error: unknown) => Promise<void> = recordDeadLetter,
  options: {
    alertRetentionGap?: (gap: RetentionGapInfo) => Promise<unknown>;
  } = {},
): Promise<number> {
  const lastLedger = await cursor.get();
  if (contractIds.length === 0) return lastLedger;

  // One filter, one request: the RPC ORs the contract ids inside it, so the
  // escrow, dispute and reputation streams arrive in the same batch response.
  const filters = buildEventFilters(contractIds);
  if (filters.length === 0) return lastLedger;

  // Retention-window check (#504): if the cursor is older than what the RPC
  // still retains, the skipped ledgers cannot be replayed. Alert loudly
  // rather than silently clamping to the earliest available ledger.
  try {
    const latestForGap = await chainTip(source);
    if (latestForGap !== null) {
      const gap = getRetentionGap(lastLedger, latestForGap);
      if (gap) {
        const alert = options.alertRetentionGap ?? ((g: RetentionGapInfo) => checkRetentionWindowAlert(g));
        try {
          await alert(gap);
        } catch (alertErr) {
          console.error("[indexer] retention gap alert failed:", alertErr);
        }
      }
    }
  } catch {
    // A tip failure must not stop event processing.
  }

  let currentStartLedger: number | undefined = await resolveStartLedger(source, lastLedger);
  let currentCursor: string | undefined = undefined;
  let maxLatestLedger = lastLedger;
  const failed: Array<{ event: ContractEventLike; error: unknown }> = [];

  while (true) {
    const res = await source.getEvents({
      ...(currentCursor ? { cursor: currentCursor } : { startLedger: currentStartLedger }),
      filters,
      limit: EVENT_PAGE_LIMIT,
    });

    maxLatestLedger = Math.max(maxLatestLedger, res.latestLedger);

    for (const event of res.events) {
      try {
        await dispatch(event);
      } catch (err) {
        // One bad event must not block the rest of the batch, but it does block
        // the cursor: durable replay ownership lives in the dead-letter row.
        console.error(`[indexer] failed to process event ${event.id ?? "?"}`, err);
        failed.push({ event, error: err });
        try {
          await onError(event, err);
        } catch (storeErr) {
          console.error("[indexer] could not record the failed event", storeErr);
        }
      }
    }

    if (res.events.length < EVENT_PAGE_LIMIT) {
      break;
    }

    const lastEvent = res.events[res.events.length - 1];
    if (lastEvent?.id) {
      if (lastEvent.id === currentCursor) {
        // Cursor did not advance, break to avoid an infinite loop
        break;
      }
      currentCursor = lastEvent.id;
      currentStartLedger = undefined;
    } else if (lastEvent?.ledger) {
      const nextLedger = lastEvent.ledger + 1;
      if (currentStartLedger !== undefined && nextLedger <= currentStartLedger) {
        break;
      }
      currentStartLedger = nextLedger;
      currentCursor = undefined;
    } else {
      break;
    }
  }

  if (failed.length > 0) {
    const firstFailed = failed.reduce((min, item) =>
      item.event.ledger < min.event.ledger ? item : min,
    );
    const failedLedger = firstFailed.event.ledger;
    // Never advance past the failed event (and never move backwards).
    const safeLedger = Math.max(lastLedger, Math.min(maxLatestLedger, failedLedger - 1));
    if (cursor.markFailed) {
      await cursor.markFailed(firstFailed.event, firstFailed.error).catch(() => undefined);
    }
    await cursor.set(safeLedger);
    return safeLedger;
  }

  if (cursor.clearFailed) {
    await cursor.clearFailed().catch(() => undefined);
  }
  // Advance only after every event across all pages has been processed.
  const next = Math.max(lastLedger, maxLatestLedger);
  await cursor.set(next);
  return next;
}

// ---------------------------------------------------------------------------
// Dead letters
// ---------------------------------------------------------------------------

/** Stable key for an event: RPC ids are stable, so a rewind re-uses the row. */
function deadLetterKey(event: ContractEventLike): string {
  return event.id ?? `ledger-${event.ledger}-${decodeEventName(event) ?? "unknown"}`;
}

/**
 * Persist an event the indexer could not apply. The cursor still advances, so
 * this row is the only trace that a state change was skipped.
 */
export async function recordDeadLetter(
  event: ContractEventLike,
  error: unknown,
): Promise<void> {
  const message = (error instanceof Error ? error.message : String(error)).slice(
    0,
    MAX_ERROR_LENGTH,
  );
  const id = deadLetterKey(event);
  const eventPayload = serializeDeadLetterEvent(event);

  await prisma.indexerDeadLetter.upsert({
    where: { id },
    create: {
      id,
      ledger: event.ledger,
      eventName: decodeEventName(event),
      contractId: (event as { contractId?: string }).contractId ?? null,
      error: message,
      eventPayload,
    },
    update: {
      attempts: { increment: 1 },
      error: message,
      eventPayload,
    },
  });
}

export function serializeDeadLetterEvent(event: ContractEventLike) {
  return {
    ledger: event.ledger,
    topic: event.topic.map((value) => value.toXDR("base64")),
    value: event.value.toXDR("base64"),
    ...(event.id ? { id: event.id } : {}),
    ...(event.txHash ? { txHash: event.txHash } : {}),
    ...(event.ledgerClosedAt ? { ledgerClosedAt: event.ledgerClosedAt } : {}),
  };
}

/** Restore the raw event persisted alongside a dead-letter row. */
export function restoreDeadLetterEvent(payload: unknown): ContractEventLike {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Dead letter has no replayable event payload");
  }
  const row = payload as Record<string, unknown>;
  if (
    !Number.isInteger(row.ledger) ||
    !Array.isArray(row.topic) ||
    !row.topic.every((value) => typeof value === "string") ||
    typeof row.value !== "string"
  ) {
    throw new Error("Dead letter event payload is invalid");
  }

  try {
    return {
      ledger: row.ledger as number,
      topic: row.topic.map((value) => xdr.ScVal.fromXDR(value, "base64")),
      value: xdr.ScVal.fromXDR(row.value, "base64"),
      ...(typeof row.id === "string" ? { id: row.id } : {}),
      ...(typeof row.txHash === "string" ? { txHash: row.txHash } : {}),
      ...(typeof row.ledgerClosedAt === "string" ? { ledgerClosedAt: row.ledgerClosedAt } : {}),
    };
  } catch (err) {
    throw new Error(
      `Failed to decode XDR from dead letter event payload: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

export const MAX_DEAD_LETTER_ATTEMPTS = 5;
export const DEAD_LETTER_BASE_BACKOFF_MS = 60_000;

export interface RetryDeadLettersOptions {
  maxAttempts?: number;
  baseBackoffMs?: number;
  now?: Date;
  store?: IndexerStore;
  /** Replay ownership identity; defaults to a per-call random owner (#504). */
  ownerId?: string;
  /** Claims older than this are considered abandoned and may be taken over. */
  claimTtlMs?: number;
}

/**
 * Scheduled background retry routine for dead-letter indexer events (issue #245).
 * Queries dead letters where attempts < maxAttempts and exponential backoff has elapsed,
 * re-dispatches each using dispatchEvent(), removes succeeded records, and increments
 * attempts on failure.
 */
export async function retryDeadLetters(options?: RetryDeadLettersOptions): Promise<{
  retried: number;
  succeeded: number;
  failed: number;
}> {
  if (!prisma?.indexerDeadLetter?.findMany) {
    return { retried: 0, succeeded: 0, failed: 0 };
  }

  const maxAttempts = options?.maxAttempts ?? config.DEAD_LETTER_MAX_ATTEMPTS ?? MAX_DEAD_LETTER_ATTEMPTS;
  const baseBackoffMs = options?.baseBackoffMs ?? DEAD_LETTER_BASE_BACKOFF_MS;
  const now = options?.now ?? new Date();

  const candidates = await prisma.indexerDeadLetter.findMany({
    where: {
      attempts: { lt: maxAttempts },
    },
    orderBy: { lastSeenAt: "asc" },
  });

  const eligible = candidates.filter((row) => {
    const backoffMs = baseBackoffMs * Math.pow(2, Math.max(0, row.attempts - 1));
    return now.getTime() - row.lastSeenAt.getTime() >= backoffMs;
  });

  const ownerId = options?.ownerId ?? `retry-${process.pid}-${now.getTime()}-${Math.random().toString(36).slice(2)}`;
  const claimTtlMs = options?.claimTtlMs ?? 5 * 60_000;
  const claimStaleBefore = new Date(now.getTime() - claimTtlMs);
  const deadLetterModel = (prisma as any).indexerDeadLetter;
  const supportsClaims = typeof deadLetterModel?.updateMany === "function";

  let succeeded = 0;
  let failed = 0;

  for (const row of eligible) {
    // Durable replay ownership (#504): only the replica that atomically claims
    // the dead letter may replay it. Expired claims from dead replicas can be
    // taken over after claimTtlMs.
    if (supportsClaims) {
      try {
        const claimed = await deadLetterModel.updateMany({
          where: {
            id: row.id,
            OR: [{ claimedBy: null }, { claimedAt: { lt: claimStaleBefore } }],
          },
          data: { claimedBy: ownerId, claimedAt: now },
        });
        if ((claimed?.count ?? 0) === 0) continue;
      } catch {
        continue;
      }
    }

    try {
      const event = restoreDeadLetterEvent(row.eventPayload);
      await dispatchEvent(event, options?.store ?? prisma);
      await prisma.indexerDeadLetter.delete({ where: { id: row.id } });
      succeeded++;
      console.log(`[indexer] Successfully retried dead-letter event ${row.id}`);
    } catch (err) {
      failed++;
      const nextAttempts = row.attempts + 1;
      const message = (err instanceof Error ? err.message : String(err)).slice(0, MAX_ERROR_LENGTH);
      await prisma.indexerDeadLetter.update({
        where: { id: row.id },
        data: {
          attempts: nextAttempts,
          error: message,
          lastSeenAt: now,
          ...(supportsClaims ? { claimedBy: null, claimedAt: null } : {}),
        },
      });
      if (nextAttempts >= maxAttempts) {
        console.warn(
          `[indexer] Dead-letter event ${row.id} exhausted retries (${nextAttempts}/${maxAttempts}). Flagged for administrative inspection.`,
        );
      } else {
        console.warn(
          `[indexer] Dead-letter retry failed for event ${row.id} (attempt ${nextAttempts}/${maxAttempts}):`,
          err,
        );
      }
    }
  }

  return {
    retried: eligible.length,
    succeeded,
    failed,
  };
}

export function startDeadLetterRetryWorker(options?: {
  intervalMs?: number;
  maxAttempts?: number;
  baseBackoffMs?: number;
}): { stop: () => Promise<void> } {
  const intervalMs = options?.intervalMs ?? config.DEAD_LETTER_RETRY_INTERVAL_MS ?? 300_000;
  let stopped = false;
  let inFlight: Promise<unknown> | null = null;

  const tick = () => {
    if (stopped || inFlight) return;
    inFlight = retryDeadLetters(options)
      .catch((err) => {
        console.error("[indexer] Background dead-letter retry worker error:", err);
      })
      .finally(() => {
        inFlight = null;
      });
  };

  const timer = setInterval(tick, intervalMs);

  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await inFlight;
    },
  };
}

// ---------------------------------------------------------------------------
// Dispatch + handlers
// ---------------------------------------------------------------------------

/**
 * Each event's `#[topic]` data fields, in `topic[1..]` order (docs/EVENTS.md).
 *
 * `created` and `funded` are deliberately absent: their topic is the client
 * address and their `escrow_id` is an ordinary data field. Every other event
 * carries `escrow_id` (or, for `approved`, `dispute_id`) in `topic[1]`, so
 * decoding only the value map left those handlers with no id to look the row up
 * by — `handleDisputeOpened`, `handleRaised`, `handleRefunded`,
 * `handleMilestoneReleased`, `handleResolved` and `handleRated` all returned
 * without doing anything, so the mirror silently stopped tracking the chain
 * after funding.
 */
export const EVENT_TOPIC_FIELDS: Record<string, string[]> = {
  milestone_released: ["escrow_id"],
  milestone_reclaimed: ["escrow_id"],
  cancelled: ["escrow_id"],
  milestones_updated: ["escrow_id"],
  dispute_opened: ["escrow_id"],
  resolved: ["escrow_id"],
  refunded: ["escrow_id"],
  raised: ["escrow_id"],
  dispute_resolved: ["escrow_id"],
  approved: ["dispute_id"],
  rated: ["escrow_id"],
  // Admin config events carry the signing admin in topic[1] (#501).
  threshold_updated: ["admin"],
  arbitrator_added: ["admin"],
  arbitrator_removed: ["admin"],
  code_updated: ["admin"],
  dispute_contract_updated: ["admin"],
  dispute_contract_proposed: ["admin"],
  dispute_contract_cancelled: ["admin"],
};

/**
 * Apply one decoded event to the database. Exported so tests can drive a
 * sequence of events through the real handlers against a fake store.
 */
export async function dispatchEvent(
  event: ContractEventLike,
  store: IndexerStore = prisma,
): Promise<void> {
  const name = decodeEventName(event);
  if (!name || !KNOWN_EVENTS.has(name)) return; // unknown events are ignored

  const data = decodeEventFields(event, EVENT_TOPIC_FIELDS[name] ?? []);
  // The id lives in the data map for `created`/`funded` and in the `#[topic]`
  // field for every other event (see lib/events.ts).
  const escrowId = eventEscrowId(event);
  if (escrowId !== null && data.escrow_id === undefined) {
    data.escrow_id = escrowId;
  }

  // Stable event identity for processed-event claims (#504). Replaying an
  // event already applied leaves state, notifications and webhooks untouched.
  const eventKey =
    event.id ??
    `${event.ledger}-${name}-${String(escrowId ?? data.dispute_id ?? data.admin ?? "none")}`;
  const claims = store.indexerProcessedEvent;
  if (claims?.findUnique) {
    try {
      const seen = await claims.findUnique({ where: { id: eventKey } });
      if (seen) return;
    } catch {
      // Claim lookup is best-effort; idempotent handlers remain the backstop.
    }
  }

  // Record the event itself (issue #72). Best-effort: history is derived data,
  // and a failure to store it must not stop the state mirror below from being
  // updated — a dropped history row is recoverable by replaying the event,
  // whereas a skipped state change is what the dead-letter table exists for.
  try {
    const row = buildChainEvent(event, name, data);
    if (row && store.chainEvent?.upsert) {
      await store.chainEvent.upsert({ where: { id: row.id }, create: row, update: {} });
    }
  } catch (err) {
    console.error(`[indexer] could not record event ${event.id ?? "?"} in the history`, err);
  }

  switch (name) {
    case "created":
      await handleCreated(escrowId, store);
      break;
    case "funded":
      await handleFunded(escrowId, store);
      break;
    case "milestones_updated":
      await handleMilestonesUpdated(escrowId, data, store);
      break;
    case "milestone_released":
      await handleMilestoneReleased(data, store as unknown as MilestoneReleaseStores, event);
      break;
    case "milestone_reclaimed":
      await handleMilestoneReclaimed(data, store as unknown as MilestoneSettlementStores, event);
      break;
    case "cancelled":
      await handleCancelled(escrowId, store as unknown as CancelledStores);
      break;
    case "dispute_opened":
      await handleDisputeOpened(store as unknown as DisputeLifecycleStores, data);
      break;
    case "resolved":
    case "dispute_resolved":
      await handleResolved(escrowId, store, data, event);
      break;
    case "refunded":
      await handleRefunded(store as unknown as DisputeLifecycleStores, data);
      break;
    case "raised":
      await handleRaised(
        store as unknown as DisputeLifecycleStores,
        data,
        event.txHash ?? null,
      );
      break;
    case "approved":
      await handleApproved(data, store, event);
      break;
    case "threshold_updated":
      await handleThresholdUpdated(data, store, event);
      break;
    case "arbitrator_added":
      await handleArbitratorAdded(data, store, event);
      break;
    case "arbitrator_removed":
      await handleArbitratorRemoved(data, store, event);
      break;
    case "code_updated":
    case "dispute_contract_updated":
    case "dispute_contract_proposed":
    case "dispute_contract_cancelled":
      await handleContractConfigEvent(name, data, store, event);
      break;
    case "rated":
      await handleRated(escrowId, data, store);
      break;
    default:
      break;
  }

  if (claims) {
    try {
      const claimData = {
        id: eventKey,
        ledger: event.ledger,
        eventName: name,
      };
      if (claims.upsert) {
        await claims.upsert({ where: { id: eventKey }, create: claimData, update: {} });
      } else if (claims.create) {
        await claims.create({ data: claimData });
      }
    } catch (err: any) {
      if (err?.code !== "P2002") {
        console.error(`[indexer] could not claim processed event ${eventKey}`, err);
      }
    }
  }

  // Queue webhooks for external subscribers (issue #313, #493).
  // Delivery is decoupled from event processing: the event is persisted to the
  // durable outbox and a background worker performs the HTTP calls with
  // timeouts, bounded concurrency and retries. A slow or hanging subscriber can
  // therefore never delay cursor advancement or subsequent ledger processing.
  try {
    await enqueueWebhookEvent(name, data, store, eventKey);
  } catch (err) {
    console.error(`[indexer] failed to enqueue webhooks for event ${name}:`, err);
  }
}

function asBigInt(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  return null;
}

function asNumber(value: unknown): number | null {
  const big = asBigInt(value);
  return big === null ? null : Number(big);
}

function asAddress(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

// ---------------------------------------------------------------------------
// Transaction history (issue #72)
// ---------------------------------------------------------------------------

/**
 * The fields an event moves value in, summed when an event splits funds.
 *
 * Deliberately narrow: `created` and `milestones_updated` report a total (the
 * escrow's), not a movement, so they carry no amount and a history row for them
 * shows none rather than a misleading figure.
 */
const EVENT_AMOUNT_FIELDS: Record<string, string[]> = {
  funded: ["amount"],
  milestone_released: ["amount"],
  milestone_reclaimed: ["amount"],
  refunded: ["amount"],
  // The two shares are what the ruling actually distributed.
  resolved: ["client_share", "freelancer_share"],
  dispute_resolved: ["client_share", "freelancer_share"],
};

/** A new `ChainEvent` row: how an indexed event is stored for a history view. */
export interface ChainEventRow {
  id: string;
  escrowId: bigint;
  action: string;
  /** In the asset's integer base units, or `null` when the event moves nothing. */
  amount: string | null;
  txHash: string | null;
  ledger: number;
  createdAt: Date;
}

/** The value an event moved, in base units, or `null` if it moved none. */
function eventAmount(name: string, data: Record<string, unknown>): string | null {
  const fields = EVENT_AMOUNT_FIELDS[name];
  if (!fields) return null;
  const values = fields
    .map((field) => asBigInt(data[field]))
    .filter((value): value is bigint => value !== null);
  if (values.length === 0) return null;
  return values.reduce((total, value) => total + value, 0n).toString();
}

/**
 * Turn an event into the row a history view reads, or `null` when it cannot be
 * one: an event is only history if it belongs to an escrow and has a value we
 * would store.
 *
 * Pure, so the amount extraction and the fallbacks are unit-testable without a
 * database (see `__tests__/indexer.test.ts`).
 */
export function buildChainEvent(
  event: ContractEventLike,
  name: string,
  data: Record<string, unknown>,
): ChainEventRow | null {
  const escrowId = asBigInt(data.escrow_id);
  if (escrowId === null) return null;

  // RPC ids are stable, so a replayed event upserts the same row; the composed
  // key is only for fixtures that carry no id.
  const id = event.id ?? `${event.ledger}-${name}-${escrowId}`;

  const closedAt = event.ledgerClosedAt ? new Date(event.ledgerClosedAt) : null;
  const createdAt =
    closedAt && !Number.isNaN(closedAt.getTime()) ? closedAt : new Date();

  return {
    id,
    escrowId,
    action: name,
    amount: eventAmount(name, data),
    txHash: event.txHash ?? null,
    ledger: event.ledger,
    createdAt,
  };
}

async function notifyParticipants(
  escrowId: bigint,
  type: NotificationType,
  title: string,
  message: string,
  jobStore?: { findUnique(args: { where: { escrowId: bigint } }): Promise<unknown> },
  options: { dedupeKey?: string; store?: IndexerStore } = {},
): Promise<boolean> {
  try {
    if (config.NODE_ENV === "test") return false;
    const notificationModel = (options.store?.notification ?? prisma.notification) as any;
    if (!notificationModel?.create) return false;
    // A custom fake job store without its own notification store would fall
    // through to the real database; skip rather than sending phantom writes.
    if (
      jobStore &&
      jobStore !== (prisma.job as unknown) &&
      !options.store?.notification
    ) {
      return false;
    }
    const finder = jobStore ?? prisma.job;
    const rawJob = await finder.findUnique({
      where: { escrowId },
    });
    if (!rawJob || typeof rawJob !== "object") return false;
    const job = rawJob as { id: string; clientId?: string; freelancerId?: string | null };
    const recipients = [job.clientId, job.freelancerId].filter((id): id is string => Boolean(id));
    if (recipients.length === 0) return false;

    let created = 0;
    await Promise.all(
      recipients.map(async (userId) => {
        const dedupeKey = options.dedupeKey ? `${options.dedupeKey}:${userId}` : undefined;
        if (dedupeKey && typeof notificationModel.findUnique === "function") {
          try {
            const existing = await notificationModel.findUnique({ where: { dedupeKey } });
            if (existing) return;
          } catch {
            // Fall through to create; unique constraint still protects when real DB.
          }
        }
        try {
          await notificationModel.create({
            data: {
              userId,
              jobId: job.id,
              type,
              title: maskAddresses(title),
              message: maskAddresses(message),
              ...(dedupeKey ? { dedupeKey } : {}),
            },
          });
          created++;
        } catch (err: any) {
          if (err?.code !== "P2002") throw err;
        }
      }),
    );
    return created > 0;
  } catch {
    // Gracefully ignore notification failure if database is unavailable or mocked
    return false;
  }
}

export async function handleCreated(escrowId: bigint | null, store: IndexerStore): Promise<void> {
  if (escrowId === null) return;
  const result = await store.job.updateMany({ where: { escrowId }, data: { status: "CREATED" } });
  if (result.count === 0) {
    throw new Error(`unlinked escrow: no job found for escrow id ${escrowId}`);
  }
}

export async function handleFunded(escrowId: bigint | null, store: IndexerStore): Promise<void> {
  if (escrowId === null) return;
  const result = await store.job.updateMany({
    where: { escrowId },
    // Shared with POST /api/escrow/sync/:jobId so the two writers of the funded
    // transition cannot disagree again (issue #43).
    data: { status: FUNDED_JOB_STATUS },
  });
  if (result.count === 0) {
    throw new Error(`unlinked escrow: no job found for escrow id ${escrowId}`);
  }
  await notifyParticipants(escrowId, "FUNDED", "Escrow Funded", "Escrow has been funded.", store.job);
}

/**
 * `update_milestones` replaces the whole breakdown and emits only `count` and
 * `total_amount`. The event can reconcile an unchanged breakdown, but cannot
 * rebuild an edited one; mark mismatched rows stale until the client records
 * the confirmed breakdown through `PUT /api/escrow/:escrowId/milestones`.
 */
async function handleMilestonesUpdated(
  escrowId: bigint | null,
  data: Record<string, unknown>,
  store: IndexerStore,
): Promise<void> {
  const totalAmount = asBigInt(data.total_amount);
  const count = asNumber(data.count);
  if (escrowId === null || totalAmount === null || totalAmount <= 0n || count === null || count < 0) {
    return;
  }

  const job = await store.job.findUnique({ where: { escrowId }, include: { milestones: true } });
  if (!job) return;

  const decimals = ASSETS[String(job.asset).toUpperCase()]?.decimals ?? 7;
  const currentMilestoneTotal = job.milestones.reduce(
    (sum, milestone) => sum + toBaseUnits(milestone.amount.toString(), decimals),
    0n,
  );
  if (job.milestones.length !== count || currentMilestoneTotal !== totalAmount) {
    await store.milestone.updateMany({
      where: { jobId: job.id },
      data: { isStale: true },
    });
  }
  await store.job.update({
    where: { id: job.id },
    data: { totalAmount: fromBaseUnits(totalAmount, decimals) },
  });
}

/**
 * The slice of `prisma` the milestone-release handler reads and writes, kept
 * structural (like `DisputeLifecycleStores`) so a partial-then-full sequence can
 * be driven through the real handler against an in-memory store.
 */
export interface MilestoneReleaseStores {
  job: {
    findUnique(args: {
      where: { escrowId: bigint };
      include: { milestones: true };
    }): Promise<MilestoneReleaseJob | null>;
    update(args: { where: { id: string }; data: { status: JobStatus } }): Promise<unknown>;
  };
  milestone: {
    update(args: {
      where: { id: string };
      data: {
        status?: MilestoneStatus;
        releasedAt?: Date;
        releasedAmount?: string;
        preResolutionReleasedAmount?: string;
        releaseEventIds?: string[];
      };
    }): Promise<unknown>;
  };
  milestoneRelease?: {
    upsert?(args: any): Promise<any>;
    create?(args: any): Promise<any>;
  };
}

/** The job row `handleMilestoneReleased` loads, milestones included. */
export interface MilestoneReleaseJob {
  id: string;
  /** Asset symbol the job pays in — selects the decimal scale for the amounts. */
  asset: string;
  milestones: Array<{
    id: string;
    index: number;
    status: MilestoneStatus;
    /** Prisma `Decimal` at runtime; anything stringifiable works here. */
    amount: { toString(): string } | string | number;
    releasedAmount: { toString(): string } | string | number;
    preResolutionReleasedAmount?: { toString(): string } | string | number | null;
    releaseEventIds?: string[];
  }>;
}

/**
 * A `milestone_released` event is emitted by *both* `release_milestone` and
 * `release_partial`, and its `amount` is the sum paid by *this* call — not the
 * milestone's total. Marking the milestone RELEASED on every event (the
 * behaviour before issue #25) records a half-paid milestone as done and
 * completes the job while the freelancer is still owed the remainder.
 *
 * So the handler accumulates: each event's `amount` is added to the milestone's
 * `releasedAmount`, and the milestone only flips to RELEASED once the running
 * total reaches `amount`. Comparing the event's amount to the milestone
 * total instead would still be wrong for a partial-then-full sequence, because
 * `release_milestone` emits only the *remaining* amount after earlier partials.
 * The job completes only when every milestone is fully released.
 */
export async function handleMilestoneReleased(
  data: Record<string, unknown>,
  store: MilestoneReleaseStores = prisma as unknown as MilestoneReleaseStores,
  event?: ContractEventLike,
): Promise<void> {
  const escrowId = asBigInt(data.escrow_id);
  const index = asNumber(data.index);
  if (escrowId === null || index === null) return;

  const job = await store.job.findUnique({
    where: { escrowId },
    include: { milestones: true },
  });
  if (!job) return;

  const milestone = job.milestones.find((m) => m.index === index);
  if (!milestone) return;

  // Replaying the same event id must not count a payment twice (#502/#504).
  const alreadyApplied = Array.isArray(milestone.releaseEventIds) && event?.id
    ? milestone.releaseEventIds.includes(event.id)
    : false;
  if (alreadyApplied) return;

  // Amounts arrive as i128 base units; the milestone columns are decimals in
  // the asset's human units. Convert both to base units (exact bigint math),
  // then store the human-unit string back.
  const decimals = ASSETS[job.asset.toUpperCase()]?.decimals ?? 7;
  const milestoneTotal = toBaseUnits(String(milestone.amount), decimals);
  const eventAmount = asBigInt(data.amount) ?? 0n;
  const releasedSoFar =
    toBaseUnits(String(milestone.releasedAmount ?? 0), decimals) + eventAmount;

  // A zero-amount milestone cannot be "released" by arithmetic; leave it alone.
  const fullyReleased = milestoneTotal > 0n && releasedSoFar >= milestoneTotal;
  const nextEventIds = event?.id
    ? [...new Set([...(milestone.releaseEventIds ?? []), event.id])]
    : milestone.releaseEventIds;

  await store.milestone.update({
    where: { id: milestone.id },
    data: {
      ...(fullyReleased
        ? {
            status: "RELEASED" as MilestoneStatus,
            releasedAt: new Date(),
            // Clamp: the chain never over-releases, but a stray event must not
            // push the stored total past the milestone.
            releasedAmount: formatAmount(milestoneTotal, decimals),
          }
        : { releasedAmount: formatAmount(releasedSoFar, decimals) }),
      ...(nextEventIds ? { releaseEventIds: nextEventIds } : {}),
    },
  });

  // Preserve exact release provenance/history when the store supports it.
  if (event?.id && store.milestoneRelease) {
    const row = {
      eventId: event.id,
      milestoneId: milestone.id,
      action: "milestone_released",
      amountBaseUnits: eventAmount,
      ledger: event.ledger,
      txHash: event.txHash ?? null,
    };
    try {
      if (store.milestoneRelease.upsert) {
        await store.milestoneRelease.upsert({
          where: { eventId: event.id },
          create: row,
          update: {},
        });
      } else if (store.milestoneRelease.create) {
        await store.milestoneRelease.create({ data: row });
      }
    } catch (err: any) {
      if (err?.code !== "P2002") throw err;
    }
  }

  if (!fullyReleased) return;

  const allReleased = job.milestones.every(
    (m) => m.id === milestone.id || m.status === "RELEASED",
  );
  if (allReleased) {
    await store.job.update({ where: { id: job.id }, data: { status: "COMPLETED" } });
  }
}

// ---------------------------------------------------------------------------
// Dispute lifecycle
// ---------------------------------------------------------------------------

/**
 * The slice of `prisma` the dispute-lifecycle handlers touch, kept structural so
 * the event sequence is unit-testable with an in-memory store instead of a
 * database (the same approach as `RatedStores`).
 */
export interface DisputeLifecycleStores {
  job: {
    findUnique(args: {
      where: { escrowId: bigint };
      include?: unknown;
    }): Promise<{ id: string; title?: string; client?: any; freelancer?: any } | null>;
    updateMany(args: {
      where: { escrowId: bigint };
      data: { status: JobStatus };
    }): Promise<unknown>;
  };
  dispute: {
    upsert(args: {
      where: { jobId: string };
      create: {
        onChainId: bigint;
        jobId: string;
        raisedByAddress: string;
        reason: string;
        status?: DisputeStatus;
        raiseTxHash?: string;
      };
      update: {
        onChainId: bigint;
        raisedByAddress: string;
        status?: DisputeStatus;
        raiseTxHash?: string;
      };
    }): Promise<unknown>;
    updateMany(args: {
      where: { job: { escrowId: bigint }; status: { in: DisputeStatus[] } };
      data: { status: DisputeStatus; resolvedAt: Date };
    }): Promise<unknown>;
  };
}


/** Dispute statuses that are still open — exactly the ones a refund has to close. */
const OPEN_DISPUTE_STATUSES: DisputeStatus[] = ["RAISED", "UNDER_REVIEW"];

/**
 * `dispute_opened` (escrow.open_dispute) only marks the job DISPUTED.
 *
 * It deliberately creates no Dispute row: the on-chain dispute has no id or
 * reason until `dispute.raise`, so there is nothing to record yet. The row is
 * created when `raised` is indexed below, which is why a job can be DISPUTED
 * with an empty `disputes[]` between the two transactions (docs/DISPUTES.md).
 */
export async function handleDisputeOpened(
  db: DisputeLifecycleStores,
  data: Record<string, unknown>,
): Promise<void> {
  const escrowId = asBigInt(data.escrow_id);
  if (escrowId === null) return;
  await db.job.updateMany({ where: { escrowId }, data: { status: "DISPUTED" } });
  await notifyParticipants(
    escrowId,
    "DISPUTED",
    "Dispute Opened",
    "A dispute has been opened for the job.",
    db.job,
  );
}

/**
 * `escrow.resolve` pays out every milestone and marks the escrow Completed in
 * one transaction, publishing only `resolved`. There are no per-milestone
 * `milestone_released` events for that payout, so the milestones have to be
 * settled here: otherwise an arbitrated job is COMPLETED while all of its
 * milestones stay PENDING with `releasedAt: null` forever, and every
 * milestone-derived view (progress, unreleased amount, earnings) is wrong for
 * the one case where the database is furthest from the chain.
 *
 * The contract sets each milestone's `released_amount` to its full `amount`
 * before it distributes the shares (`escrow/src/lib.rs` → `resolve`), so the
 * mirror has to write `releasedAmount` too. Flipping only `status`/`releasedAt`
 * left it at its `0` default: a resolved job was COMPLETED with milestones that
 * were RELEASED but appeared to have paid out nothing, so every aggregate built
 * on `releasedAmount` (earnings, payment history, audit totals) under-counted
 * those escrows. `handleMilestoneReleased` already stamps the full total, and a
 * resolution is the same terminal release for every milestone.
 *
 * The milestones are updated one row at a time because `releasedAmount` is the
 * row's own `amount` (converted through the asset's decimals), which an
 * `updateMany` cannot express. `releasedAt` is the same instant for the job, the
 * dispute and the milestones, because the contract changes them all in a single
 * transaction.
 */
export async function handleResolved(
  escrowId: bigint | null,
  store: IndexerStore,
  data: Record<string, unknown> = {},
  event?: ContractEventLike,
): Promise<void> {
  if (escrowId === null) return;

  const job = await store.job.findUnique({
    where: { escrowId },
    include: { milestones: true },
  });

  // Load the linked dispute where the store supports it, so replay detection,
  // prior partial releases and notification dedupe have durable state (#502).
  let existingDispute: any = null;
  const disputeModel = store.dispute as any;
  try {
    if (typeof disputeModel.findFirst === "function") {
      existingDispute = await disputeModel.findFirst({
        where: { job: { escrowId } },
        include: { approvals: true },
      });
    } else if (typeof disputeModel.findUnique === "function") {
      existingDispute = await disputeModel.findUnique({
        where: { job: { escrowId } },
        include: { approvals: true },
      });
    }
  } catch {
    existingDispute = null;
  }

  const sameResolutionEvent =
    Boolean(event?.id) &&
    existingDispute?.resolutionEventId === event!.id &&
    existingDispute?.status === "RESOLVED";
  if (sameResolutionEvent) {
    return;
  }

  const alreadyResolved =
    existingDispute?.status === "RESOLVED" || existingDispute?.resolutionEventId != null;

  let decimals = 7;
  let milestones: Array<any> = [];
  if (job) {
    decimals = ASSETS[String(job.asset).toUpperCase()]?.decimals ?? 7;
    milestones = Array.isArray((job as any).milestones) ? (job as any).milestones : [];
  }

  const clientBase = asBigInt(data.client_share);
  const freelancerBase = asBigInt(data.freelancer_share);
  const hasShares = clientBase !== null && freelancerBase !== null;

  // Capture what the freelancer had already been paid before the resolution
  // overwrites milestones with their full released amount (#502).
  let priorReleasedBase = 0n;
  const priorByMilestone = new Map<string, bigint>();
  if (!alreadyResolved) {
    for (const milestone of milestones) {
      const priorValue =
        milestone.preResolutionReleasedAmount !== null &&
        milestone.preResolutionReleasedAmount !== undefined
          ? String(milestone.preResolutionReleasedAmount)
          : String(milestone.releasedAmount ?? "0");
      const prior = toBaseUnits(priorValue, decimals);
      priorByMilestone.set(milestone.id, prior);
      priorReleasedBase += prior;
    }
  } else if (existingDispute?.priorReleasedBaseUnits !== null && existingDispute?.priorReleasedBaseUnits !== undefined) {
    try {
      priorReleasedBase = BigInt(existingDispute.priorReleasedBaseUnits);
    } catch {
      priorReleasedBase = 0n;
    }
  }

  const resolvedAt = new Date();
  await store.job.updateMany({ where: { escrowId }, data: { status: "COMPLETED" } });

  const disputeData: Record<string, unknown> = {
    status: "RESOLVED",
    resolvedAt,
  };
  if (hasShares) {
    disputeData.clientShare = formatAmount(clientBase!, decimals);
    disputeData.freelancerShare = formatAmount(freelancerBase!, decimals);
    disputeData.clientShareBaseUnits = clientBase;
    disputeData.freelancerShareBaseUnits = freelancerBase;
  }
  if (!alreadyResolved) {
    disputeData.priorReleasedBaseUnits = priorReleasedBase;
  }
  if (event && !existingDispute?.resolutionEventId) {
    disputeData.resolutionLedger = event.ledger;
    disputeData.resolutionTxHash = event.txHash ?? null;
    disputeData.resolutionEventId = event.id ?? null;
    if (event.txHash) {
      disputeData.resolvedTxHash = event.txHash;
    }
  }
  await store.dispute.updateMany({
    where: { job: { escrowId } },
    data: disputeData as any,
  });

  if (job) {
    for (const milestone of milestones) {
      const amount = toBaseUnits(String(milestone.amount), decimals);
      const prior = priorByMilestone.get(milestone.id);
      const preservedPrior =
        milestone.preResolutionReleasedAmount !== undefined &&
        milestone.preResolutionReleasedAmount !== null
          ? String(milestone.preResolutionReleasedAmount)
          : prior !== undefined
            ? formatAmount(prior, decimals)
            : undefined;
      await store.milestone.update({
        where: { id: milestone.id },
        data: {
          status: "RELEASED",
          releasedAt: resolvedAt,
          releasedAmount: formatAmount(amount, decimals),
          ...(preservedPrior !== undefined
            ? { preResolutionReleasedAmount: preservedPrior }
            : {}),
        } as any,
      });
    }
  }

  const notifyAlreadyDone = existingDispute?.resolutionNotified === true;
  if (!notifyAlreadyDone) {
    const shareSummary = hasShares
      ? ` Client share: ${formatAmount(clientBase!, decimals)}, freelancer share: ${formatAmount(freelancerBase!, decimals)}.`
      : "";
    const notified = await notifyParticipants(
      escrowId,
      "RESOLVED",
      "Dispute Resolved",
      `The dispute has been resolved.${shareSummary}`,
      store.job as any,
      { dedupeKey: `dispute-resolved:${escrowId}`, store },
    );
    if (notified && existingDispute?.id) {
      try {
        await store.dispute.updateMany({
          where: { job: { escrowId } },
          data: { resolutionNotified: true } as any,
        });
      } catch {
        // Best-effort flag update; dedupeKey still prevents duplicate sends.
      }
    }
  }
}

/**
 * The store `handleMilestoneReclaimed` writes through: the job's milestones so
 * the settlement can be told apart from a release, and the one milestone row it
 * marks settled.
 */
export interface MilestoneSettlementStores {
  job: {
    findUnique(args: {
      where: { escrowId: bigint };
      include?: unknown;
    }): Promise<{
      id: string;
      milestones: Array<{
        id: string;
        index: number;
        status: MilestoneStatus;
        amount: { toString(): string } | string | number;
        releaseEventIds?: string[];
      }>;
    } | null>;
    update(args: {
      where: { id: string };
      data: { status: JobStatus };
    }): Promise<unknown>;
  };
  milestone: {
    update(args: {
      where: { id: string };
      data: {
        status: MilestoneStatus;
        releasedAt: Date;
        releasedAmount: string;
        releaseEventIds?: string[];
        preResolutionReleasedAmount?: string;
      };
    }): Promise<unknown>;
  };
  milestoneRelease?: {
    upsert?(args: any): Promise<any>;
    create?(args: any): Promise<any>;
  };
}

/**
 * `milestone_reclaimed` — the client took back one overdue milestone's
 * unreleased remainder (`escrow.reclaim_milestone`).
 *
 * On chain the milestone is settled (`released_amount == amount`), but the money
 * went to the *client*, not the freelancer. The mirror therefore marks it
 * RELEASED with the whole amount, rather than running the running-total
 * arithmetic of `handleMilestoneReleased`: that would count the refund as a
 * payment and leave the milestone looking partly unpaid.
 *
 * Reclaiming one milestone leaves the rest of the escrow running, so the job
 * only becomes REFUNDED when no unreleased milestone is left — the same
 * condition the contract uses to move the escrow to `Refunded`.
 */
export async function handleMilestoneReclaimed(
  data: Record<string, unknown>,
  store: MilestoneSettlementStores = prisma as unknown as MilestoneSettlementStores,
  event?: ContractEventLike,
): Promise<void> {
  const escrowId = asBigInt(data.escrow_id);
  const index = asNumber(data.index);
  if (escrowId === null || index === null) return;

  const job = await store.job.findUnique({
    where: { escrowId },
    include: { milestones: true },
  });
  if (!job) return;

  const milestone = job.milestones.find((m) => m.index === index);
  if (!milestone) return;

  // Replaying the same event id must not re-settle or re-notify (#504).
  if (event?.id && Array.isArray(milestone.releaseEventIds) && milestone.releaseEventIds.includes(event.id)) {
    return;
  }
  const nextEventIds = event?.id
    ? [...new Set([...(milestone.releaseEventIds ?? []), event.id])]
    : milestone.releaseEventIds;
  const priorReleased = String((milestone as any).releasedAmount ?? "0");

  await store.milestone.update({
    where: { id: milestone.id },
    data: {
      status: "RELEASED",
      releasedAt: new Date(),
      // The reclaim settled the milestone in full, so nothing further is owed.
      releasedAmount: milestone.amount.toString(),
      ...(nextEventIds ? { releaseEventIds: nextEventIds } : {}),
      // Preserve what the freelancer had already been paid before reclaim.
      ...(priorReleased !== "0"
        ? { preResolutionReleasedAmount: priorReleased }
        : {}),
    } as any,
  });

  if (event?.id && store.milestoneRelease) {
    const row = {
      eventId: event.id,
      milestoneId: milestone.id,
      action: "milestone_reclaimed",
      amountBaseUnits: asBigInt(data.amount) ?? 0n,
      ledger: event.ledger,
      txHash: event.txHash ?? null,
    };
    try {
      if (store.milestoneRelease.upsert) {
        await store.milestoneRelease.upsert({
          where: { eventId: event.id },
          create: row,
          update: {},
        });
      } else if (store.milestoneRelease.create) {
        await store.milestoneRelease.create({ data: row });
      }
    } catch (err: any) {
      if (err?.code !== "P2002") throw err;
    }
  }

  const allSettled = job.milestones.every(
    (m) => m.id === milestone.id || m.status === "RELEASED",
  );
  if (allSettled) {
    await store.job.update({ where: { id: job.id }, data: { status: "REFUNDED" } });
  }
}

/** The job slice `handleCancelled` writes through. */
export interface CancelledStores {
  job: {
    updateMany(args: {
      where: { escrowId: bigint; status: JobStatus };
      data: { status: JobStatus };
    }): Promise<unknown>;
  };
}

/**
 * `cancelled` — the client closed an unfunded `Created` escrow
 * (`escrow.cancel`, Created → Cancelled).
 *
 * Only a job still `CREATED` is updated: the contract itself refuses to cancel
 * anything that was funded, so a well-formed event can only ever describe an
 * unfunded job. The guard keeps a replayed event from regressing a row that has
 * since moved on to COMPLETED and back into CANCELLED.
 */
export async function handleCancelled(
  escrowId: bigint | null,
  store: CancelledStores = prisma as unknown as CancelledStores,
): Promise<void> {
  if (escrowId === null) return;
  await store.job.updateMany({
    where: { escrowId, status: "CREATED" },
    data: { status: "CANCELLED" },
  });
}

/**
 * `refunded` is emitted by both `reclaim_expired` (Active → Refunded) and
 * `reclaim_after_dispute_timeout` (Disputed → Refunded), and by
 * `reclaim_milestone` once it settles the last outstanding milestone.
 *
 * The escrow is now terminal, so no later event will ever close the dispute it
 * was tied to. Left alone, the row keeps status RAISED/UNDER_REVIEW with
 * `resolvedAt` null forever and every "open disputes" view reports a job whose
 * funds already went back to the client. So the refund also closes the open
 * disputes for that escrow: status REFUNDED (not RESOLVED, which means a panel
 * ruled) with `resolvedAt` stamped. `reclaim_expired` runs from Active and so
 * matches no dispute — that is expected.
 */
export async function handleRefunded(
  db: DisputeLifecycleStores,
  data: Record<string, unknown>,
): Promise<void> {
  const escrowId = asBigInt(data.escrow_id);
  if (escrowId === null) return;

  await db.job.updateMany({ where: { escrowId }, data: { status: "REFUNDED" } });

  await db.dispute.updateMany({
    where: { job: { escrowId }, status: { in: OPEN_DISPUTE_STATUSES } },
    data: { status: "REFUNDED", resolvedAt: new Date() },
  });

  try {
    const job = await db.job.findUnique({
      where: { escrowId },
      include: { client: true, freelancer: true },
    });
    if (job && job.title) await notifyEscrowRefunded(job as any);
  } catch (notifyErr) {
    console.error("[notifications] Failed to send refund notification:", notifyErr);
  }
}

/**
 * `raised` (dispute.raise) attaches the on-chain dispute id to the job's
 * dispute, creating the row if the API never recorded one.
 *
 * Upserted on `jobId`, not on `onChainId`: `POST /api/disputes` writes the row
 * (with the reason) before the contract has minted an id, so a row already
 * exists for the job and its `onChainId` is still null. Keying on `onChainId`
 * alone — as this handler used to — matches nothing and inserts a second row,
 * leaving the job with one dispute holding the reason and another holding the
 * id. One row per job is also a database constraint now (`Dispute.jobId` is
 * unique), which is the same invariant `dispute.raise` enforces on-chain
 * (`AlreadyRaised` for a second raise on the same escrow).
 *
 * The event wins for the two fields it carries: `raised_by` is the address the
 * contract validated as a party, while the row's `raisedByAddress` is merely
 * whoever called `POST /api/disputes`, and the two differ when one party records
 * the dispute and the other raises it. `reason` is not in the event, so the
 * stored one is left untouched — it is the only copy.
 *
 * Idempotent: re-running it for the same event re-writes the same values, so a
 * cursor rewind cannot duplicate or corrupt the row.
 */
export async function handleRaised(
  db: DisputeLifecycleStores,
  data: Record<string, unknown>,
  txHash: string | null = null,
): Promise<void> {
  const escrowId = asBigInt(data.escrow_id);
  const disputeId = asBigInt(data.dispute_id);
  if (escrowId === null || disputeId === null) return;

  const job = await db.job.findUnique({ where: { escrowId } });
  if (!job) return;

  await db.dispute.upsert({
    where: { jobId: job.id },
    create: {
      onChainId: disputeId,
      jobId: job.id,
      raisedByAddress: String(data.raised_by ?? ""),
      reason: "",
      // `raised` is the confirmation; a row created here is real, not PENDING.
      status: "RAISED",
      ...(txHash ? { raiseTxHash: txHash } : {}),
    },
    update: {
      onChainId: disputeId,
      raisedByAddress: String(data.raised_by ?? ""),
      status: "RAISED",
      ...(txHash ? { raiseTxHash: txHash } : {}),
    },
  });
}


/**
 * The slice of prisma `handleApproved` writes through (#519).
 */
export interface ApprovalStores {
  dispute: {
    findUnique(args: {
      where: { onChainId: bigint };
      select?: { id: true };
    }): Promise<{ id: string } | null>;
  };
  disputeApproval?: {
    upsert(args: {
      where: {
        disputeId_panelVersion_arbitrator: {
          disputeId: string;
          panelVersion: number;
          arbitrator: string;
        };
      };
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    }): Promise<unknown>;
  };
}

/**
 * Persist an on-chain `approved` event (#519).
 *
 * Keyed uniquely by `(dispute, panelVersion, arbitrator)` so replaying the same
 * event (or a later vote change within one panel version) is idempotent, while
 * a panel rotation produces a new `panelVersion` and retains both records.
 */
export async function handleApproved(
  db: ApprovalStores,
  data: Record<string, unknown>,
  event?: ContractEventLike,
): Promise<void> {
  const disputeId = asBigInt(data.dispute_id);
  const panelVersion = asNumber(data.panel_version);
  const arbitrator = asAddress(data.arbitrator);
  const clientShare = asBigInt(data.client_share);
  const freelancerShare = asBigInt(data.freelancer_share);
  if (
    disputeId === null ||
    panelVersion === null ||
    arbitrator === null ||
    clientShare === null ||
    freelancerShare === null
  ) {
    return;
  }
  if (!db.disputeApproval) return;

  const dispute = await db.dispute.findUnique({
    where: { onChainId: disputeId },
    select: { id: true },
  });
  if (!dispute) {
    throw new Error(
      `unlinked dispute: no dispute found for on-chain id ${disputeId} (approved event)`,
    );
  }

  const ledger = event?.ledger ?? 0;
  const closedAt = event?.ledgerClosedAt ? new Date(event.ledgerClosedAt) : null;
  const approvedAt =
    closedAt && !Number.isNaN(closedAt.getTime()) ? closedAt : new Date();
  const eventId =
    event?.id ?? `${ledger}-approved-${disputeId}-${panelVersion}-${arbitrator}`;
  const common = {
    clientShare: clientShare.toString(),
    freelancerShare: freelancerShare.toString(),
    eventId,
    txHash: event?.txHash ?? null,
    ledger: BigInt(ledger),
    approvedAt,
  };

  await db.disputeApproval.upsert({
    where: {
      disputeId_panelVersion_arbitrator: {
        disputeId: dispute.id,
        panelVersion,
        arbitrator,
      },
    },
    create: {
      disputeId: dispute.id,
      panelVersion,
      arbitrator,
      ...common,
    },
    update: common,
  });
}

// ---------------------------------------------------------------------------
// Dispute approvals + configuration events (#501)
// ---------------------------------------------------------------------------

function jsonSafe(value: unknown): unknown {
  try {
    return JSON.parse(
      JSON.stringify(value, (_key, val) => (typeof val === "bigint" ? val.toString() : val)),
    );
  } catch {
    return null;
  }
}

async function readDisputeConfig(store: IndexerStore): Promise<any | null> {
  const model = store.disputeConfigState;
  if (typeof model?.findUnique !== "function") return null;
  try {
    return await model.findUnique({ where: { id: "main" } });
  } catch {
    return null;
  }
}

async function writeDisputeConfig(store: IndexerStore, data: Record<string, unknown>): Promise<void> {
  const model = store.disputeConfigState;
  if (!model) return;
  try {
    if (typeof model.upsert === "function") {
      await model.upsert({
        where: { id: "main" },
        create: { id: "main", panelVersion: 0, ...data },
        update: data,
      });
    } else if (typeof model.update === "function") {
      await model.update({ where: { id: "main" }, data });
    }
  } catch (err) {
    console.error("[indexer] could not persist dispute config state", err);
  }
}

async function recordConfigEvent(
  eventName: string,
  data: Record<string, unknown>,
  store: IndexerStore,
  event?: ContractEventLike,
): Promise<void> {
  const model = store.configEvent;
  if (!model) return;
  const id = event?.id ?? `${event?.ledger ?? 0}-${eventName}`;
  const row = {
    id,
    eventName,
    contractId: (event as any)?.contractId ?? null,
    ledger: event?.ledger ?? 0,
    txHash: event?.txHash ?? null,
    payload: jsonSafe(data) as any,
  };
  try {
    if (typeof model.upsert === "function") {
      await model.upsert({ where: { id }, create: row, update: {} });
    } else if (typeof model.create === "function") {
      await model.create({ data: row });
    }
  } catch (err: any) {
    if (err?.code !== "P2002") {
      console.error("[indexer] could not store contract config audit event", err);
    }
  }
}

/**
 * `approved` — an arbitrator recorded an approval vote for the dispute's
 * proposed split. The event carries `dispute_id` in topic[1] and the arbitrator
 * in the data map; no escrow id. Idempotent per event id and per
 * (dispute, panel version, arbitrator), matching the contract's Proposal key.
 */
export async function handleApproved(
  data: Record<string, unknown>,
  store: IndexerStore,
  event?: ContractEventLike,
): Promise<void> {
  const disputeId = asBigInt(data.dispute_id);
  const arbitrator = asAddress(data.arbitrator);
  if (disputeId === null || arbitrator === null) return;

  const disputeModel = store.dispute as any;
  let dispute: any = null;
  try {
    if (typeof disputeModel.findFirst === "function") {
      dispute = await disputeModel.findFirst({
        where: { onChainId: disputeId },
        include: { job: true, approvals: true },
      });
    } else if (typeof disputeModel.findUnique === "function") {
      dispute = await disputeModel.findUnique({
        where: { onChainId: disputeId },
        include: { job: true, approvals: true },
      });
    }
  } catch {
    dispute = null;
  }
  if (!dispute) return;
  if (dispute.status === "RESOLVED" || dispute.status === "REFUNDED") return;

  if (event?.id && dispute.lastApprovalEventId === event.id) return;
  const currentApproved: string[] = Array.isArray(dispute.approvedBy)
    ? [...dispute.approvedBy]
    : [];
  // One vote per arbitrator per panel version. A replay from the same address
  // in the same panel version is a duplicate, even without a recorded event id.
  if (currentApproved.includes(arbitrator)) return;

  const config = await readDisputeConfig(store);
  const panelVersion =
    typeof dispute.panelVersion === "number" ? dispute.panelVersion : Number(config?.panelVersion ?? 0);
  const threshold =
    dispute.approvalThreshold !== null && dispute.approvalThreshold !== undefined
      ? Number(dispute.approvalThreshold)
      : config?.threshold !== null && config?.threshold !== undefined
        ? Number(config.threshold)
        : null;

  const nextCount = (typeof dispute.approvalCount === "number" && dispute.approvalCount >= 0
    ? dispute.approvalCount
    : currentApproved.length) + 1;
  const nextApproved = [...currentApproved, arbitrator];
  const wasRaised = dispute.status === "RAISED";
  const nextStatus = wasRaised ? "UNDER_REVIEW" : dispute.status;
  const underReviewAt = wasRaised ? new Date() : (dispute.underReviewAt ?? new Date());

  const updateData: Record<string, unknown> = {
    status: nextStatus,
    approvalCount: nextCount,
    approvedBy: nextApproved,
    approvalThreshold: threshold,
    panelVersion,
    underReviewAt,
    ...(event
      ? {
          lastApprovalEventId: event.id ?? dispute.lastApprovalEventId ?? null,
          lastApprovalLedger: event.ledger,
          lastApprovalTxHash: event.txHash ?? null,
        }
      : {}),
  };

  try {
    if (typeof disputeModel.update === "function") {
      await disputeModel.update({ where: { id: dispute.id }, data: updateData });
    } else if (typeof disputeModel.updateMany === "function") {
      await disputeModel.updateMany({ where: { id: dispute.id }, data: updateData });
    }
  } catch (err) {
    console.error("[indexer] could not update dispute approval progress", err);
    throw err;
  }

  const approvalModel = store.disputeApproval;
  if (approvalModel) {
    const approvalRow = {
      disputeId: dispute.id,
      arbitratorAddress: arbitrator,
      panelVersion,
      eventId: event?.id ?? null,
      ledger: event?.ledger ?? null,
      txHash: event?.txHash ?? null,
    };
    try {
      if (typeof approvalModel.upsert === "function") {
        await approvalModel.upsert({
          where: {
            disputeId_panelVersion_arbitratorAddress: {
              disputeId: dispute.id,
              panelVersion,
              arbitratorAddress: arbitrator,
            },
          },
          create: approvalRow,
          update: {},
        });
      } else if (typeof approvalModel.create === "function") {
        await approvalModel.create({ data: approvalRow });
      }
    } catch (err: any) {
      if (err?.code !== "P2002") {
        console.error("[indexer] could not persist dispute approval vote", err);
      }
    }
  }

  const escrowId = dispute.job?.escrowId ?? dispute.escrowId ?? null;
  if (escrowId !== null && escrowId !== undefined) {
    await notifyParticipants(
      BigInt(escrowId),
      "DISPUTED",
      "Dispute Approval Recorded",
      `An arbitrator approved the dispute split (${nextCount}${threshold !== null ? `/${threshold}` : ""}).`,
      store.job as any,
      {
        dedupeKey: event?.id
          ? `dispute-approval:${dispute.id}:${event.id}`
          : `dispute-approval:${dispute.id}:${panelVersion}:${arbitrator}`,
        store,
      },
    );
  }
}

/** `threshold_updated` — panel approval quorum changed. */
export async function handleThresholdUpdated(
  data: Record<string, unknown>,
  store: IndexerStore,
  event?: ContractEventLike,
): Promise<void> {
  const threshold = asNumber(data.new_threshold);
  if (threshold === null || threshold < 0) return;
  const existing = await readDisputeConfig(store);
  await writeDisputeConfig(store, {
    threshold,
    panelVersion: existing?.panelVersion ?? 0,
    ...(event
      ? { lastEventLedger: event.ledger, lastEventId: event.id ?? null }
      : {}),
  });
  try {
    await store.dispute.updateMany({
      where: {
        status: { in: ["RAISED", "UNDER_REVIEW"] as DisputeStatus[] },
      } as any,
      data: { approvalThreshold: threshold } as any,
    });
  } catch {
    // Open-dispute propagation is best-effort; new approvals read config state.
  }
  await recordConfigEvent("threshold_updated", data, store, event);
}

/** `arbitrator_added` — panel member added; votes in progress stay valid. */
export async function handleArbitratorAdded(
  data: Record<string, unknown>,
  store: IndexerStore,
  event?: ContractEventLike,
): Promise<void> {
  const arbitrator = asAddress(data.arbitrator);
  const panelSize = asNumber(data.panel_size);
  const existing = await readDisputeConfig(store);
  const current: string[] = Array.isArray(existing?.arbitrators) ? existing.arbitrators : [];
  const nextArbitrators = arbitrator
    ? [...new Set([...current, arbitrator])]
    : current;
  await writeDisputeConfig(store, {
    arbitrators: nextArbitrators,
    ...(panelSize !== null ? { panelSize } : {}),
    panelVersion: existing?.panelVersion ?? 0,
    ...(event
      ? { lastEventLedger: event.ledger, lastEventId: event.id ?? null }
      : {}),
  });
  await recordConfigEvent("arbitrator_added", data, store, event);
}

/**
 * `arbitrator_removed` — the contract bumps the panel version and invalidates
 * votes; mirror that by resetting open disputes' approval progress.
 */
export async function handleArbitratorRemoved(
  data: Record<string, unknown>,
  store: IndexerStore,
  event?: ContractEventLike,
): Promise<void> {
  const arbitrator = asAddress(data.arbitrator);
  const panelSize = asNumber(data.panel_size);
  const existing = await readDisputeConfig(store);
  const current: string[] = Array.isArray(existing?.arbitrators) ? existing.arbitrators : [];
  const nextArbitrators = arbitrator
    ? current.filter((address) => address !== arbitrator)
    : current;
  const nextPanelVersion = Number(existing?.panelVersion ?? 0) + 1;
  await writeDisputeConfig(store, {
    arbitrators: nextArbitrators,
    ...(panelSize !== null ? { panelSize } : {}),
    panelVersion: nextPanelVersion,
    ...(event
      ? { lastEventLedger: event.ledger, lastEventId: event.id ?? null }
      : {}),
  });
  try {
    await store.dispute.updateMany({
      where: {
        status: { in: ["RAISED", "UNDER_REVIEW"] as DisputeStatus[] },
      } as any,
      data: {
        approvalCount: 0,
        approvedBy: [],
        panelVersion: nextPanelVersion,
        ...(existing?.threshold !== null && existing?.threshold !== undefined
          ? { approvalThreshold: Number(existing.threshold) }
          : {}),
      } as any,
    });
  } catch {
    // Best-effort as above.
  }
  // Historical DisputeApproval rows from older panel versions are kept as
  // audit trail; they are ignored by approval progress because they are keyed
  // by (dispute, panelVersion, arbitrator) and the dispute is on nextPanelVersion.
  await recordConfigEvent("arbitrator_removed", data, store, event);
}

/** Escrow/dispute code and dispute-contract rotation events: audit only. */
export async function handleContractConfigEvent(
  eventName: string,
  data: Record<string, unknown>,
  store: IndexerStore,
  event?: ContractEventLike,
): Promise<void> {
  await recordConfigEvent(eventName, data, store, event);
}

// ---------------------------------------------------------------------------
// Rated events
// ---------------------------------------------------------------------------

/**
 * The slice of `prisma` `applyRatedEvent` touches, kept structural so the
 * handler is unit-testable with an in-memory store instead of a database
 * (the same approach as `AuthNonceStore` in lib/authNonce.ts).
 */
export interface RatedStores {
  job: {
    findUnique(args: { where: { escrowId: bigint } }): Promise<{ id: string } | null>;
  };
  user: {
    upsert(args: {
      where: { stellarAddress: string };
      create: { stellarAddress: string };
      update: Record<string, never>;
    }): Promise<{ id: string }>;
  };
  rating: {
    upsert(args: {
      where: { raterId_jobId: { raterId: string; jobId: string } };
      create: { jobId: string; raterId: string; rateeId: string; score: number };
      update: { rateeId: string; score: number };
    }): Promise<unknown>;
  };
}

/** A decoded `rated` event, or `null` when a field is missing/malformed. */
interface RatedEvent {
  escrowId: bigint;
  rater: string;
  ratee: string;
  score: number;
}

function parseRatedEvent(escrowId: bigint, data: Record<string, unknown>): RatedEvent | null {
  const rater = asAddress(data.rater);
  const ratee = asAddress(data.ratee);
  const score = asNumber(data.score);
  if (escrowId === null || rater === null || ratee === null || score === null) return null;
  return { escrowId, rater, ratee, score };
}

/** What `applyRatedEvent` did, so callers (and tests) can tell them apart. */
export type RatedOutcome =
  | { status: "applied"; jobId: string; score: number }
  | { status: "skipped"; reason: "malformed" | "unknown-job" };

/**
 * Persist a `rated` event as a single Rating row.
 *
 * `reputation.submit` is the only way a rating is created, and a client can
 * bypass this API entirely (`stellar contract invoke`, `scripts/demo_testnet.sh`),
 * so for those ratings the event is the only record we get. The row is keyed by
 * `(rater, job)` — the same key `POST /api/reputation` uses — so a row that the
 * API wrote before the transaction landed is updated in place rather than
 * duplicated, and the on-chain score (authoritative) overwrites the placeholder
 * while the off-chain `comment` is preserved.
 *
 * A rating event whose escrow has no off-chain Job row is skipped: `Rating.jobId`
 * is required, and inventing a job from a rating would put fabricated data in
 * the listing. The event is logged so it can be reconciled by hand.
 *
 * `escrowId` is the event's `#[topic]` field, which is why it is passed in
 * rather than read from the data map — see `eventEscrowId` in lib/events.ts.
 */
export async function applyRatedEvent(
  db: RatedStores,
  escrowId: bigint,
  data: Record<string, unknown>,
): Promise<RatedOutcome> {
  const event = parseRatedEvent(escrowId, data);
  if (!event) return { status: "skipped", reason: "malformed" };

  const job = await db.job.findUnique({ where: { escrowId: event.escrowId } });
  if (!job) return { status: "skipped", reason: "unknown-job" };

  // An on-chain rater/ratee may never have authenticated against this API, so
  // materialise the user rows rather than dropping the rating on the floor.
  const [rater, ratee] = await Promise.all([
    db.user.upsert({
      where: { stellarAddress: event.rater },
      create: { stellarAddress: event.rater },
      update: {},
    }),
    db.user.upsert({
      where: { stellarAddress: event.ratee },
      create: { stellarAddress: event.ratee },
      update: {},
    }),
  ]);

  await db.rating.upsert({
    where: { raterId_jobId: { raterId: rater.id, jobId: job.id } },
    create: {
      jobId: job.id,
      raterId: rater.id,
      rateeId: ratee.id,
      score: event.score,
    },
    // On-chain score wins; keep any comment the API stored.
    update: { rateeId: ratee.id, score: event.score },
  });

  // The public directory aggregates these rows, so cached pages would keep the
  // previous score until the TTL expired (issue #290).
  invalidateFreelancerDirectory();

  return { status: "applied", jobId: job.id, score: event.score };
}

async function handleRated(
  escrowId: bigint | null,
  data: Record<string, unknown>,
  store: IndexerStore,
): Promise<void> {
  // `escrow_id` is the event's #[topic] field, so it is not in the data map;
  // without it the rating cannot be matched to a job.
  if (escrowId === null) return;

  const outcome = await applyRatedEvent(store as unknown as RatedStores, escrowId, data);

  if (outcome.status === "applied") {
    console.log("[indexer] rated job", outcome.jobId, "score", outcome.score);
    return;
  }

  if (outcome.reason === "unknown-job") {
    console.warn(
      `[indexer] rated event for escrow ${escrowId} has no job record; ` +
        "the rating cannot be stored until the job exists (see POST /api/escrow/sync/:jobId).",
    );
    return;
  }

  console.warn("[indexer] ignored a malformed rated event", data);
}

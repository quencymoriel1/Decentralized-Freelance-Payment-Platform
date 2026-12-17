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
 *                refunded, dispute_bond_updated, dispute_limit_updated,
 *                dispute_bond_refunded, dispute_bond_forfeited,
 *                dispute_contract_updated, dispute_contract_proposed,
 *                dispute_contract_cancelled, code_updated (chain history/
 *                config audit; no job state update where not applicable)
 *   dispute    — raised, approved, dispute_resolved, threshold_updated,
 *                arbitrator_added, arbitrator_removed, code_updated
 *   reputation — rated
 *
 * Most events carry their `escrow_id` in `topic[1]`; exceptions are
 * `created`/`funded` (client topic, escrow_id in data), `approved` (dispute_id
 * topic) and admin config events (admin topic). `decodeEventFields` merges the
 * two so handlers always see the topic field (see `EVENT_TOPIC_FIELDS`).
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
  dispute_bond_refunded: ["escrow_id"],
  dispute_bond_forfeited: ["escrow_id"],
  resolved: ["escrow_id"],
  refunded: ["escrow_id"],
  raised: ["escrow_id"],
  dispute_resolved: ["escrow_id"],
  approved: ["dispute_id"],
  rated: ["escrow_id"],
  // Admin config events carry the signing admin in topic[1] (#501 / B2-20).
  threshold_updated: ["admin"],
  arbitrator_added: ["admin"],
  arbitrator_removed: ["admin"],
  code_updated: ["admin"],
  dispute_bond_updated: ["admin"],
  dispute_limit_updated: ["admin"],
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
  const claims = store.index

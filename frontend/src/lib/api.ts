/**
 * api.ts
 *
 * Minimal client for the backend REST API. Only the endpoints the frontend
 * needs; `VITE_API_URL` configures the base URL (default localhost:3000).
 *
 * Contributor Notes:
 * - Jobs reach this client from the backend, whose contract-event indexer
 *   (`backend/src/indexer.ts`) syncs chain state into the database. A job can
 *   therefore appear here without this client having created it.
 * - `totalAmount`/`escrowId` come from Prisma and may serialize as strings.
 * - `authenticate` caches the JWT it gets back, per address: signing the
 *   challenge prompts the wallet, and the messaging view would otherwise prompt
 *   on every unread refresh. See the comment on the cache below.
 */

export const API_BASE_URL = import.meta.env.VITE_API_URL ?? "http://localhost:3000";

import { instrumentedFetch } from "./webVitals";
import {
  ApiError,
  apiErrorFromUnknown,
  errorMessageFromPayload,
  parseApiError,
  type ApiErrorDetail,
  type ApiErrorPayload,
} from "./apiError";

export { ApiError };
export type { ApiErrorDetail, ApiErrorPayload };

/**
 * How long a token from `authenticate` is reused.
 *
 * Deliberately under the server's 7-day JWT expiry, so a cached token is never
 * presented after the server has stopped accepting it.
 */
const TOKEN_TTL_MS = 6 * 24 * 60 * 60 * 1000;

/** Signed-in sessions, keyed by Stellar address. */
const tokenCache = new Map<string, { token: string; expiresAt: number }>();
/** In-flight challenges, so two components mounting together share one prompt. */
const pendingAuth = new Map<string, Promise<string>>();

/** sessionStorage key prefix shared with NotificationsBell and other consumers. */
const TOKEN_KEY_PREFIX = "auth_token_";
/** Bumped whenever auth state is cleared so an in-flight challenge cannot restore it. */
let authEpoch = 0;

export function authTokenStorageKey(address: string): string {
  return `${TOKEN_KEY_PREFIX}${address}`;
}

function readStoredToken(address: string): string | null {
  try {
    return globalThis.sessionStorage?.getItem(authTokenStorageKey(address)) ?? null;
  } catch {
    return null;
  }
}

function writeStoredToken(address: string, token: string): void {
  try {
    globalThis.sessionStorage?.setItem(authTokenStorageKey(address), token);
  } catch {
    // Ignore storage quota or access errors.
  }
}

function removeStoredTokens(address?: string): void {
  try {
    const storage = globalThis.sessionStorage;
    if (!storage) return;
    if (address !== undefined) {
      storage.removeItem(authTokenStorageKey(address));
      return;
    }
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith(TOKEN_KEY_PREFIX)) keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
  } catch {
    // Ignore storage access errors.
  }
}

/**
 * Return the cached bearer token for an address, checking both the in-memory
 * cache and the shared sessionStorage key (used by NotificationsBell).
 */
export function getCachedAuthToken(address: string): string | null {
  const cached = tokenCache.get(address);
  if (cached) {
    if (cached.expiresAt > Date.now()) return cached.token;
    tokenCache.delete(address);
    removeStoredTokens(address);
    return null;
  }
  const stored = readStoredToken(address);
  if (stored) {
    tokenCache.set(address, { token: stored, expiresAt: Date.now() + TOKEN_TTL_MS });
    return stored;
  }
  return null;
}

/** Drop a cached token (all addresses when called with none). */
export function clearAuthToken(address?: string): void {
  authEpoch += 1;
  if (address === undefined) {
    tokenCache.clear();
    pendingAuth.clear();
    removeStoredTokens();
  } else {
    tokenCache.delete(address);
    pendingAuth.delete(address);
    removeStoredTokens(address);
  }
}

// ---------------------------------------------------------------------------
// Session expiration (issue #364)
// ---------------------------------------------------------------------------

/**
 * A request that failed with HTTP 401 and is waiting for the user to re-sign.
 *
 * `retry` re-issues the original request with the fresh token and resolves to
 * the same value the original call would have returned. `reject` settles the
 * original promise when the user dismisses the modal instead of re-signing.
 */
export interface SessionExpiredRequest {
  /** The URL the failed request targeted, for display/debugging. */
  url: string;
  /** Re-run the original request with a fresh bearer token. */
  retry: (token: string) => Promise<unknown>;
  /** Settle the original promise as failed (user dismissed the modal). */
  reject: (error: Error) => void;
}

/** How long concurrent 401 callers wait for re-authentication before giving up. */
export const SESSION_RECOVERY_TIMEOUT_MS = 2 * 60 * 1000;

/** A pending 401 that is waiting on the user to re-authenticate. */
interface PendingSessionRequest {
  request: SessionExpiredRequest;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/**
 * One in-flight recovery shared by every concurrent 401. Each caller keeps its
 * own retry/reject closures so a single re-auth settles all of them.
 */
interface PendingSession {
  requests: PendingSessionRequest[];
  timer: ReturnType<typeof setTimeout> | null;
}

let pendingSession: PendingSession | null = null;
/** Subscribers notified when a 401 needs re-authentication. */
const sessionExpiredListeners = new Set<(request: SessionExpiredRequest) => void>();

/**
 * Subscribe to session-expired events. Returns an unsubscribe function.
 *
 * `App.tsx` uses this to open the re-auth modal; the listener receives the
 * failed request so it can retry it after the wallet signs a new challenge.
 */
export function onSessionExpired(
  listener: (request: SessionExpiredRequest) => void,
): () => void {
  sessionExpiredListeners.add(listener);
  return () => {
    sessionExpiredListeners.delete(listener);
  };
}

function finishSession(session: PendingSession): void {
  if (session.timer !== null) {
    clearTimeout(session.timer);
    session.timer = null;
  }
  if (pendingSession === session) pendingSession = null;
}

function rejectSession(session: PendingSession, reason: string): void {
  finishSession(session);
  const error = new Error(reason);
  for (const pending of session.requests) pending.reject(error);
}

/**
 * Resolve the pending 401s with a fresh token: every original request is
 * retried once with the new token and its own result flows back to its caller.
 */
export async function resolveSessionExpired(token: string): Promise<void> {
  const session = pendingSession;
  if (!session) return;
  finishSession(session);
  await Promise.all(
    session.requests.map(async (pending) => {
      try {
        pending.resolve(await pending.request.retry(token));
      } catch (error) {
        pending.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }),
  );
}

/**
 * Abandon every pending 401 (the user dismissed the modal or signed out). All
 * original requests reject so callers see a normal failure instead of hanging.
 */
export function rejectSessionExpired(
  reason = "Session expired; please reconnect your wallet.",
): void {
  if (!pendingSession) return;
  rejectSession(pendingSession, reason);
}

function withBearer(headers: HeadersInit | undefined, token: string): HeadersInit {
  if (headers instanceof Headers) {
    const copy = new Headers(headers);
    copy.set("Authorization", `Bearer ${token}`);
    return copy;
  }
  if (Array.isArray(headers)) {
    const entries = headers.filter(([key]) => key.toLowerCase() !== "authorization");
    entries.push(["Authorization", `Bearer ${token}`]);
    return entries;
  }
  return {
    ...((headers as Record<string, string> | undefined) ?? {}),
    Authorization: `Bearer ${token}`,
  };
}

/** Fetch wrapper that turns network/timeout/abort failures into ApiError. */
async function apiFetch(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await instrumentedFetch(url, init);
  } catch (error) {
    throw apiErrorFromUnknown(error);
  }
}

/** Authenticated fetch wrapper: 401 recovery plus ApiError normalization. */
async function apiFetchWithAuth(
  address: string | undefined,
  url: string,
  init: RequestInit,
  token?: string,
): Promise<Response> {
  try {
    return await fetchWithAuth(address, url, init, token);
  } catch (error) {
    throw apiErrorFromUnknown(error);
  }
}

/**
 * Wrap an authenticated fetch so a 401 pauses the request, asks the app to
 * re-authenticate, and then retries it with the fresh token.
 *
 * `address` is the wallet whose cached token should be dropped on 401. When it
 * is omitted the whole cache is cleared, which is safe because a 401 means the
 * presented token is no longer accepted. Concurrent 401s all join one pending
 * session and are settled together; the retried request is a raw fetch so a
 * repeated 401 surfaces to its caller instead of starting an infinite loop.
 */
async function fetchWithAuth(
  address: string | undefined,
  url: string,
  init: RequestInit,
  _token?: string,
): Promise<Response> {
  const res = await apiFetch(url, init);
  if (res.status !== 401) return res;

  clearAuthToken(address);

  if (sessionExpiredListeners.size === 0) {
    return res;
  }

  const retry = async (freshToken: string) =>
    apiFetch(url, {
      ...init,
      headers: withBearer(init.headers, freshToken),
    });

  return new Promise<Response>((resolve, reject) => {
    const request: SessionExpiredRequest = { url, retry, reject };
    const entry: PendingSessionRequest = {
      request,
      resolve: resolve as (value: unknown) => void,
      reject,
    };

    if (pendingSession) {
      // Join the in-flight prompt instead of overwriting the first caller.
      pendingSession.requests.push(entry);
      return;
    }

    const session: PendingSession = { requests: [entry], timer: null };
    session.timer = setTimeout(() => {
      if (pendingSession === session) {
        rejectSession(
          session,
          "Session recovery timed out; please reconnect your wallet.",
        );
      }
    }, SESSION_RECOVERY_TIMEOUT_MS);
    pendingSession = session;

    for (const listener of sessionExpiredListeners) {
      try {
        listener(request);
      } catch {
        // A broken listener must not prevent the remaining subscribers from being
        // notified; the pending request still resolves/rejects via the session.
      }
    }
  });
}

/** Extracts a user-facing error message from standardized error envelopes or legacy errors. */
export function extractErrorMessage(errorData: unknown, fallback: string): string {
  return errorMessageFromPayload(errorData, fallback);
}

export interface JobListQuery {
  status?: string;
  client?: string;
  freelancer?: string;
  /** Curated skill-tag slug (see `lib/tags.ts`); issue #70. */
  tag?: string;
  /** Filter by community / grant verification status (issue #314). */
  isVerified?: boolean;
  /** Keyword search across title + description (issue #62). */
  q?: string;
  /** `newest` | `oldest` | `amount_desc` | `amount_asc` (issue #62). */
  sort?: string;
  page?: number;
  limit?: number;
}

/** Build the `/api/jobs` query string, omitting empty filters. */
export function buildJobsQuery(query: JobListQuery = {}): string {
  const params = new URLSearchParams();
  if (query.status) params.set("status", query.status);
  if (query.client) params.set("client", query.client);
  if (query.freelancer) params.set("freelancer", query.freelancer);
  if (query.q) params.set("q", query.q);
  if (query.sort) params.set("sort", query.sort);
  if (query.tag) params.set("tag", query.tag);
  if (query.isVerified !== undefined) params.set("isVerified", String(query.isVerified));
  if (query.page !== undefined) params.set("page", String(query.page));
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

/** A freelancer's application for an open job (issue #63). */
export interface ProposalApi {
  id: string;
  jobId: string;
  freelancerId: string;
  coverLetter?: string | null;
  proposedRate?: string | number | null;
  status: "PENDING" | "ACCEPTED" | "REJECTED";
  createdAt: string;
  freelancer?: {
    id: string;
    stellarAddress: string;
    displayName?: string | null;
  };
}

/** A milestone row as the jobs API returns it (see the Prisma model). */
/** A file attached to a milestone as proof of delivery (issue #65). */
export interface DeliverableApi {
  id: string;
  milestoneId: string;
  fileName: string;
  fileUrl: string;
  fileSize?: number | null;
  fileType?: string | null;
  description?: string | null;
  createdAt: string;
  uploadedBy?: {
    stellarAddress: string;
    displayName?: string | null;
  };
}

export interface JobMilestoneApi {
  id?: string;
  index?: number;
  amount: string | number;
  description?: string | null;
  status: string;
  deadline?: string | null;
  releasedAt?: string | null;
  /** Amount released so far for partial releases (issue #175). */
  releasedAmount?: string | number;
  /** Deliverable files a freelancer attached (issue #65). */
  deliverables?: DeliverableApi[];
}

export interface JobApi {
  id: string;
  /** On-chain escrow id, present only once the job has been funded on-chain. */
  escrowId: string | number | null;
  title: string;
  description?: string;
  status: string;
  /** Asset symbol the job pays in (see lib/assets.ts). */
  asset?: string;
  /** Curated skill-tag slugs (see lib/tags.ts); issue #70. */
  tags?: string[];
  totalAmount: string | number;
  /** Verified ecosystem or SCF grant badge metadata (issue #314). */
  isVerified?: boolean;
  verificationSource?: string | null;
  /** ISO timestamp the off-chain record was created; used to order history. */
  createdAt?: string;
  client?: { stellarAddress: string; displayName?: string | null } | null;
  freelancer?: { stellarAddress: string } | null;
  /** Present on the list/detail responses; used by the activity summary (#73). */
  milestones?: JobMilestoneApi[];
  /** Present on the detail response; freelancer applications (issue #63). */
  proposals?: ProposalApi[];
  /** Present on the detail response; on-chain disputes for the job (#78). */
  disputes?: JobDisputeSummaryApi[];
}

/** The dispute fields `GET /api/jobs/:id` exposes on a job. */
export interface JobDisputeSummaryApi {
  id: string;
  onChainId: string | number | null;
  status: string;
  reason: string;
  createdAt?: string;
}

/** Pagination metadata returned alongside a page of jobs. */
export interface PaginationMeta {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  hasMore: boolean;
}

export interface JobsPage {
  data: JobApi[];
  pagination: PaginationMeta;
}

/**
 * Fetch a page of jobs with its pagination metadata. Throws on a non-2xx
 * response. A bare array (the pre-envelope response shape) is still accepted
 * and given best-effort metadata, so an older backend keeps working.
 */
export async function fetchJobsPage(
  query: JobListQuery = {},
  signal?: AbortSignal,
): Promise<JobsPage> {
  const res = await apiFetch(`${API_BASE_URL}/api/jobs${buildJobsQuery(query)}`, {
    signal,
  });
  if (!res.ok) throw await parseApiError(res, `Could not load jobs (HTTP ${res.status})`);
  const body = (await res.json()) as JobsPage | JobApi[];
  if (Array.isArray(body)) {
    const limit = query.limit ?? body.length;
    return {
      data: body,
      pagination: {
        total: body.length,
        page: query.page ?? 1,
        limit,
        totalPages: body.length > 0 ? 1 : 0,
        hasMore: false,
      },
    };
  }
  return body;
}

/** Fetch a page of jobs. Throws on a non-2xx response. */
export async function fetchJobs(
  query: JobListQuery = {},
  signal?: AbortSignal,
): Promise<JobApi[]> {
  return (await fetchJobsPage(query, signal)).data;
}

/** Fetch a single job by id (used for milestone deliverables, issue #65). */
export async function fetchJob(id: string): Promise<JobApi> {
  const res = await apiFetch(`${API_BASE_URL}/api/jobs/${encodeURIComponent(id)}`);
  if (!res.ok) throw await parseApiError(res, `Could not load job (HTTP ${res.status})`);
  return (await res.json()) as JobApi;
}

/**
 * Direct lookup for a job by its on-chain escrow ID (issue #173, #252).
 * Returns null if the job does not exist or has not been indexed yet (HTTP 404).
 * Throws on other non-2xx responses.
 */
export async function fetchJobByEscrow(
  escrowId: string | number | bigint,
  signal?: AbortSignal,
): Promise<JobApi | null> {
  const res = await apiFetch(
    `${API_BASE_URL}/api/jobs/by-escrow/${encodeURIComponent(escrowId.toString())}`,
    { signal },
  );
  if (res.status === 404) return null;
  if (!res.ok) throw await parseApiError(res, `Could not load job by escrow (HTTP ${res.status})`);
  return (await res.json()) as JobApi;
}

/** Fetch the proposals submitted for a job (issue #63). */
export async function fetchProposals(jobId: string, token: string): Promise<ProposalApi[]> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/jobs/${encodeURIComponent(jobId)}/proposals`,
    { headers: { Authorization: `Bearer ${token}` } },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not load proposals (HTTP ${res.status})`);
  return (await res.json()) as ProposalApi[];
}

/** Submit an application for an open job (issue #63). */
export async function submitProposal(
  jobId: string,
  input: { coverLetter?: string; proposedRate?: string | number },
  token: string,
): Promise<ProposalApi> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/jobs/${encodeURIComponent(jobId)}/proposals`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(input),
    },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not submit proposal (HTTP ${res.status})`);
  return (await res.json()) as ProposalApi;
}

/** Assign a freelancer to a job, accepting that proposal (issue #63). */
export async function assignFreelancer(
  jobId: string,
  freelancerAddress: string,
  token: string,
): Promise<JobApi> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/jobs/${encodeURIComponent(jobId)}/assign`,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ freelancerAddress }),
    },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not assign freelancer (HTTP ${res.status})`);
  return (await res.json()) as JobApi;
}

/**
 * Withdraw an unfunded job the caller owns (issue #81).
 *
 * Cancelling an already-cancelled job is accepted by the API and returns the
 * row, so a retry after a dropped response settles without a special case here.
 */
export async function cancelJob(jobId: string, token: string): Promise<JobApi> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/jobs/${encodeURIComponent(jobId)}/cancel`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not cancel the job (HTTP ${res.status})`);
  return (await res.json()) as JobApi;
}

/**
 * Every job an address took part in, as client or as freelancer.
 *
 * The API filters by one role at a time, so this asks for both and merges them:
 * a job where the same address is somehow both parties must not be listed twice.
 * Newest first, using `createdAt` when the API provided one.
 */
export async function fetchUserJobs(
  address: string,
  signal?: AbortSignal,
): Promise<JobApi[]> {
  const [asClient, asFreelancer] = await Promise.all([
    fetchJobs({ client: address, limit: 100 }, signal),
    fetchJobs({ freelancer: address, limit: 100 }, signal),
  ]);
  const byId = new Map<string, JobApi>();
  for (const job of [...asClient, ...asFreelancer]) byId.set(job.id, job);
  return [...byId.values()].sort((a, b) =>
    (b.createdAt ?? "").localeCompare(a.createdAt ?? ""),
  );
}

/** A single rating an address received, with the job it refers to. */
export interface ReceivedRatingApi {
  id: string;
  score: number;
  comment: string | null;
  /** ISO timestamp the rating was stored. */
  createdAt: string;
  job?: { id: string; title: string; escrowId: string | number | null; status: string } | null;
  rater?: { stellarAddress: string } | null;
}

/**
 * The individual ratings an address received, newest first (issue #69).
 *
 * `GET /api/reputation/:address` only returns the aggregate; this is the detail
 * behind it — score, job and date per rating.
 */
export async function fetchRatingsReceived(
  address: string,
  signal?: AbortSignal,
): Promise<ReceivedRatingApi[]> {
  const res = await apiFetch(
    `${API_BASE_URL}/api/reputation/${encodeURIComponent(address)}/ratings`,
    { signal },
  );
  if (!res.ok) throw await parseApiError(res, `Could not load ratings (HTTP ${res.status})`);
  return (await res.json()) as ReceivedRatingApi[];
}

/**
 * One indexed contract event, as the history endpoint returns it (issue #72).
 *
 * `amount` is already in whole units of `asset` (like `JobApi.totalAmount`),
 * so it is shown as-is; `txHash` is what `explorerTxUrl` turns into a link.
 */
export interface TransactionApi {
  id: string;
  escrowId: string;
  action: string;
  amount: string | null;
  asset: string | null;
  txHash: string | null;
  ledger: number;
  createdAt: string;
}

export interface TransactionHistoryApi {
  data: TransactionApi[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

/** The on-chain history for an address's escrows, newest ledger first. */
export async function fetchTransactions(
  address: string,
  page = 1,
  limit = 20,
  signal?: AbortSignal,
): Promise<TransactionHistoryApi> {
  const res = await apiFetch(
    `${API_BASE_URL}/api/users/${encodeURIComponent(address)}/transactions?page=${page}&limit=${limit}`,
    { signal },
  );
  if (!res.ok) throw await parseApiError(res, `Could not load transactions (HTTP ${res.status})`);
  return (await res.json()) as TransactionHistoryApi;
}

/** How a milestone deadline reads right now (issue #74). */
export type ReminderKind = "overdue" | "due-soon";

/** A milestone deadline that has passed or is coming up. */
export interface ReminderApi {
  jobId: string;
  title: string;
  escrowId: string | null;
  milestoneIndex: number;
  description: string | null;
  /** Whole units of the job's asset. */
  amount: string;
  deadline: string;
  kind: ReminderKind;
  role: "client" | "freelancer";
}

/**
 * The milestone reminders for an address's open jobs, overdue first.
 *
 * The deadlines are evaluated by the server against its own clock, so the client
 * only decides how to present `kind`.
 */
export async function fetchReminders(
  address: string,
  signal?: AbortSignal,
): Promise<ReminderApi[]> {
  const res = await apiFetch(
    `${API_BASE_URL}/api/users/${encodeURIComponent(address)}/reminders`,
    { signal },
  );
  if (!res.ok) throw await parseApiError(res, `Could not load reminders (HTTP ${res.status})`);
  return (await res.json()) as ReminderApi[];
}

/** One milestone as the receipt reports it. */
export interface ReceiptMilestoneApi {
  index: number;
  description: string | null;
  /** Whole units of the job's asset. */
  amount: string;
  status: string;
  deadline: string | null;
  releasedAt: string | null;
}

/** One indexed event as the receipt reports it. */
export interface ReceiptEventApi {
  id: string;
  action: string;
  /** Whole units of the job's asset, or null when the event moved nothing. */
  amount: string | null;
  /** Transaction that emitted the event, for the explorer link. */
  txHash: string | null;
  ledger: number;
  createdAt: string;
}

/**
 * A printable/exportable record of one escrow (issue #77): what was agreed, what
 * was released, and the transaction behind each step.
 */
export interface EscrowReceiptApi {
  escrowId: string;
  generatedAt: string;
  job: {
    id: string;
    title: string;
    description: string;
    status: string;
    asset: string;
    totalAmount: string;
    createdAt: string;
    expiresAt: string | null;
    client: { stellarAddress: string; displayName: string | null } | null;
    freelancer: { stellarAddress: string; displayName: string | null } | null;
  };
  milestones: ReceiptMilestoneApi[];
  events: ReceiptEventApi[];
  totals: { released: string; outstanding: string };
}

/** Fetch the receipt for an escrow. Throws, with the status, on a non-2xx. */
export async function fetchReceipt(
  escrowId: string | number | bigint,
  signal?: AbortSignal,
): Promise<EscrowReceiptApi> {
  const res = await apiFetch(
    `${API_BASE_URL}/api/escrow/${encodeURIComponent(String(escrowId))}/receipt`,
    { signal },
  );
  if (!res.ok) throw await parseApiError(res, `Could not load the receipt (HTTP ${res.status})`);
  return (await res.json()) as EscrowReceiptApi;
}

// ---------------------------------------------------------------------------
// Authenticated writes
// ---------------------------------------------------------------------------

export interface CreateJobMilestoneInput {
  description?: string;
  /**
   * Whole units of the job asset. A decimal string is exact and preferred; a
   * number is accepted but is already a binary float by the time it arrives.
   */
  amount: number | string;
  deadline?: string;
}

export interface CreateJobInput {
  title: string;
  description: string;
  /** Asset symbol the job pays in; the backend stores it on the job. */
  asset: string;
  /**
   * Curated skill-tag slugs describing the work (see lib/tags.ts). Optional:
   * the API defaults an absent list to none, so an older client still works.
   */
  tags?: string[];
  milestones: CreateJobMilestoneInput[];
  expiresAt?: string;
}

/**
 * The caller's bookmarked jobs, most recently saved first (issue #71).
 *
 * Returns the same shape as `fetchJobs`, so the dashboard renders a saved job
 * with the component it already uses for every other row.
 */
export async function fetchSavedJobs(token: string): Promise<JobApi[]> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/jobs/saved`,
    { headers: { Authorization: `Bearer ${token}` } },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not load saved jobs (HTTP ${res.status})`);
  return (await res.json()) as JobApi[];
}

/** Bookmark a job. Idempotent on the server, so a double click is harmless. */
export async function saveJob(jobId: string, token: string): Promise<void> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/jobs/${encodeURIComponent(jobId)}/save`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not save the job (HTTP ${res.status})`);
}

/** Remove a bookmark. Unsaving one that was never saved is not an error. */
export async function unsaveJob(jobId: string, token: string): Promise<void> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/jobs/${encodeURIComponent(jobId)}/save`,
    {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not remove the bookmark (HTTP ${res.status})`);
}

/**
 * Complete the wallet challenge-response flow and return a bearer token.
 * `signMessage` signs the challenge nonce per SEP-53 (see Freighter).
 *
 * The token is cached per address and reused for `TOKEN_TTL_MS`, because every
 * signature is a wallet prompt: without this, a page that refreshes an
 * authenticated read would ask the user to sign each time. Concurrent callers
 * that miss the cache share a single in-flight challenge for the same reason.
 * Pass `{ fresh: true }` to force a new challenge (e.g. after a 401).
 */
export async function authenticate(
  address: string,
  signMessage: (message: string) => Promise<string>,
  options: { fresh?: boolean } = {},
): Promise<string> {
  if (!options.fresh) {
    const cached = getCachedAuthToken(address);
    if (cached) return cached;
    const inflight = pendingAuth.get(address);
    if (inflight) return inflight;
  }

  const epoch = authEpoch;
  const challenge = (async () => {
    const challengeRes = await apiFetch(
      `${API_BASE_URL}/api/users/challenge?address=${encodeURIComponent(address)}`,
    );
    if (!challengeRes.ok) {
      throw await parseApiError(
        challengeRes,
        `Could not get an auth challenge (HTTP ${challengeRes.status})`,
      );
    }
    const { nonce } = (await challengeRes.json()) as { nonce: string };

    const signature = await signMessage(nonce);
    const authRes = await apiFetch(`${API_BASE_URL}/api/users/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ address, signature, nonce }),
    });
    if (!authRes.ok) {
      throw await parseApiError(authRes, `Authentication failed (HTTP ${authRes.status})`);
    }
    const { token } = (await authRes.json()) as { token: string };
    if (epoch !== authEpoch) {
      throw new Error("Authentication was cancelled because the session was cleared.");
    }
    tokenCache.set(address, { token, expiresAt: Date.now() + TOKEN_TTL_MS });
    writeStoredToken(address, token);
    return token;
  })();

  pendingAuth.set(address, challenge);
  try {
    return await challenge;
  } finally {
    pendingAuth.delete(address);
  }
}

/** Revoke one bearer token on the backend (POST /api/users/logout). */
export async function logout(token: string): Promise<void> {
  const res = await apiFetch(`${API_BASE_URL}/api/users/logout`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw await parseApiError(res, `Could not log out (HTTP ${res.status})`);
}

/**
 * Sign out: best-effort backend revocation of all cached bearer tokens, then
 * immediately clear every client token cache/storage entry and reject any
 * pending 401 recovery so no caller keeps hanging with a revoked session.
 */
export async function logoutAndClearAuth(address?: string): Promise<void> {
  const tokens = new Set<string>();
  if (address !== undefined) {
    const token = getCachedAuthToken(address);
    if (token) tokens.add(token);
  } else {
    for (const cached of tokenCache.values()) tokens.add(cached.token);
    try {
      const storage = globalThis.sessionStorage;
      if (storage) {
        for (let i = 0; i < storage.length; i++) {
          const key = storage.key(i);
          if (key?.startsWith(TOKEN_KEY_PREFIX)) {
            const value = storage.getItem(key);
            if (value) tokens.add(value);
          }
        }
      }
    } catch {
      // Ignore storage access errors.
    }
  }

  // Start revocation before clearing so the captured token is sent, then clear
  // client state synchronously (before the first await yields).
  const revocations = Promise.allSettled(
    [...tokens].map((token) => logout(token)),
  );
  rejectSessionExpired("You have been signed out.");
  clearAuthToken(address);
  await revocations;
}

/** Create the off-chain job record (requires a token from `authenticate`). */
export async function createJob(
  input: CreateJobInput,
  token: string,
  idempotencyKey?: string,
): Promise<JobApi> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/jobs`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: JSON.stringify(input),
    },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not save the job (HTTP ${res.status})`);
  return (await res.json()) as JobApi;
}

/** Attach the on-chain escrow id to an existing job record. */
export async function linkEscrowId(
  jobId: string,
  escrowId: number,
  token: string,
): Promise<void> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/escrow/sync/${jobId}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ escrowId }),
    },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not link the escrow (HTTP ${res.status})`);
}

export interface SubmitRatingInput {
  /** Off-chain job id — the API keys the rating on this, not the escrow id. */
  jobId: string;
  rateeAddress: string;
  score: number;
  comment?: string;
}

export interface SubmittedRating {
  id: string;
  jobId: string;
  score: number;
  comment: string | null;
}

/**
 * Record a rating off-chain and receive the server-built `reputation.submit`
 * transaction.
 *
 * The server keys the row on `(rater, job)` — the same key the indexer uses for
 * the `rated` event — so the two converge instead of duplicating.
 *
 * The returned `xdr` is not used by the app: the rating is submitted through
 * `useEscrow.submitRating`, which encodes the arguments itself (`scU32` score),
 * so the on-chain call is correct regardless of the API's builder. This client
 * is for the off-chain record (the contract stores no comment) and for
 * API-first integrators.
 */
export async function submitRating(
  input: SubmitRatingInput,
  token: string,
): Promise<{ rating: SubmittedRating; xdr: string }> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/reputation`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(input),
    },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not record the rating (HTTP ${res.status})`);
  return (await res.json()) as { rating: SubmittedRating; xdr: string };
}

export interface DisputeApi {
  id: string;
  jobId: string;
  /** Set once `dispute.raise` has confirmed (see `linkDisputeId`). */
  onChainId: string | number | null;
  status: string;
  reason: string;
  raiseTxHash?: string | null;
  resolvedTxHash?: string | null;
  resolvedByAddress?: string | null;
  onChainVerifiedAt?: string | null;
  verificationEvidence?: Record<string, unknown> | null;
}

/**
 * Record a dispute off-chain and receive the server-built `escrow.open_dispute`
 * transaction.
 *
 * The row is written before either transaction runs because the `raised` event
 * carries no reason: this row is the only place the reason the panel reads is
 * kept. Keyed on the job, so calling it twice (both parties may) returns the
 * same dispute instead of a second one.
 *
 * As with `submitRating`, the returned `xdr` is not what the app submits —
 * `useEscrow.openDispute` encodes `open_dispute` itself, so the on-chain call
 * does not depend on the API's builder. This is the off-chain record, and what
 * API-first integrators follow.
 */
export async function createDispute(
  input: { jobId: string; reason: string; txHash?: string },
  token: string,
): Promise<{ dispute: DisputeApi; xdr: string | null }> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/disputes`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(input),
    },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not record the dispute (HTTP ${res.status})`);
  return (await res.json()) as { dispute: DisputeApi; xdr: string | null };
}

/**
 * Attach the on-chain dispute id that `dispute.raise` returned to the row.
 *
 * Without this the id only arrives when the indexer next sees the `raised`
 * event, and `POST /api/disputes/:id/resolve` refuses until then. The indexer
 * writes the same field on the same row, so this is a head start, not a second
 * source of truth.
 */
export async function linkDisputeId(
  disputeId: string,
  onChainId: number | bigint,
  token: string,
  txHash?: string,
): Promise<DisputeApi> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/disputes/${disputeId}/sync`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        onChainId: Number(onChainId),
        ...(txHash ? { txHash } : {}),
      }),
    },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not record the dispute id (HTTP ${res.status})`);
  return (await res.json()) as DisputeApi;
}

export interface ResolveDisputeInput {
  /** Whole units of the job's asset (converted at its decimals by the API). */
  clientShare: number;
  freelancerShare: number;
}

/**
 * Ask the API to validate the resolve preconditions and build the
 * `dispute.arbitrate` transaction (issue #512). Authorization is checked on the
 * server against the arbitrator panel; the wallet still signs the call itself
 * through `useEscrow.resolveDispute`.
 */
export async function requestDisputeResolve(
  disputeId: string,
  input: ResolveDisputeInput,
  token: string,
): Promise<{ xdr: string }> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/disputes/${encodeURIComponent(disputeId)}/resolve`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(input),
    },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not prepare dispute resolution (HTTP ${res.status})`);
  return (await res.json()) as { xdr: string };
}

/**
 * Recover a dispute that exists on-chain but is missing or unlinked off-chain
 * (#515). The API resolves the on-chain id via `dispute_for(escrow)` when not
 * supplied, verifies ownership, and upserts one row per job.
 */
export async function reconcileDispute(
  input: {
    jobId: string;
    reason?: string;
    onChainId?: number;
    txHash?: string;
  },
  token: string,
): Promise<{
  dispute: DisputeApi;
  reconciled: boolean;
  onChainId: string;
  verifiedAt: string;
}> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/disputes/reconcile`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(input),
    },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not recover the dispute (HTTP ${res.status})`);
  return (await res.json()) as {
    dispute: DisputeApi;
    reconciled: boolean;
    onChainId: string;
    verifiedAt: string;
  };
}

// ---------------------------------------------------------------------------
// Dispute evidence (issue #78)
// ---------------------------------------------------------------------------

/** One note/attachment a party submitted to a dispute before arbitration. */
export interface DisputeEvidenceApi {
  id: string;
  disputeId: string;
  note: string | null;
  fileName: string | null;
  /** External http(s) URL; null when content is stored inline and fetched lazily. */
  fileUrl: string | null;
  fileSize: number | null;
  fileType: string | null;
  checksum?: string | null;
  hasInlineContent?: boolean;
  /** Authorized endpoint that serves this item's inline bytes on demand. */
  contentUrl?: string | null;
  createdAt: string;
  author?: { stellarAddress: string; displayName?: string | null };
}

export interface DisputeEvidenceLimits {
  maxItems: number;
  maxBytesPerItem: number;
  maxTotalBytes: number;
}

export interface DisputeEvidenceUsage {
  items: number;
  totalBytes: number;
}

export interface DisputeEvidencePage {
  evidence: DisputeEvidenceApi[];
  pageInfo: { limit: number; hasMore: boolean; nextCursor: string | null };
  limits: DisputeEvidenceLimits;
  usage: DisputeEvidenceUsage;
}

export interface DisputeEvidenceMutation {
  evidence: DisputeEvidenceApi;
  usage: DisputeEvidenceUsage;
  limits: DisputeEvidenceLimits;
}

export interface AddDisputeEvidenceInput {
  note?: string;
  fileName?: string;
  /** A public HTTPS link or a base64 `data:` URL for an allowlisted passive type. */
  fileUrl?: string;
  fileSize?: number;
  fileType?: string;
}

/**
 * One page of evidence metadata, oldest first. Readable by the job's two
 * parties and configured arbitrators; inline attachment payloads are omitted
 * from the list and fetched via `fetchDisputeEvidenceContent`.
 */
export async function fetchDisputeEvidence(
  disputeId: string,
  token: string,
  options: { cursor?: string | null; limit?: number } = {},
): Promise<DisputeEvidencePage> {
  const params = new URLSearchParams();
  if (options.cursor) params.set("cursor", options.cursor);
  if (options.limit !== undefined) params.set("limit", String(options.limit));
  const query = params.toString();
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/disputes/${encodeURIComponent(disputeId)}/evidence${
      query ? `?${query}` : ""
    }`,
    { headers: { Authorization: `Bearer ${token}` } },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not load dispute evidence (HTTP ${res.status})`);
  return (await res.json()) as DisputeEvidencePage;
}

/** Fetch one inline attachment's bytes on demand. */
export async function fetchDisputeEvidenceContent(
  disputeId: string,
  evidenceId: string,
  token: string,
): Promise<Blob> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/disputes/${encodeURIComponent(disputeId)}/evidence/${encodeURIComponent(
      evidenceId,
    )}/content`,
    { headers: { Authorization: `Bearer ${token}` } },
    token,
  );
  if (!res.ok) {
    throw await parseApiError(res, `Could not load attachment content (HTTP ${res.status})`);
  }
  return res.blob();
}

/** Add a note, a file, or both to a dispute before arbitration. */
export async function addDisputeEvidence(
  disputeId: string,
  input: AddDisputeEvidenceInput,
  token: string,
): Promise<DisputeEvidenceMutation> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/disputes/${encodeURIComponent(disputeId)}/evidence`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(input),
    },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not add dispute evidence (HTTP ${res.status})`);
  return (await res.json()) as DisputeEvidenceMutation;
}

// ---------------------------------------------------------------------------
// Dispute approvals and anti-griefing economics (#519, #520)
// ---------------------------------------------------------------------------

export interface DisputeApprovalApi {
  id: string;
  panelVersion: number;
  arbitrator: string;
  clientShare: string;
  freelancerShare: string;
  txHash: string | null;
  ledger: number;
  eventId: string;
  approvedAt: string;
  validForActivePanel: boolean;
}

export interface DisputeApprovalsApi {
  disputeId: string;
  onChainId: string;
  panelVersion: number;
  threshold: number;
  panel: string[];
  approvals: DisputeApprovalApi[];
}

/** Indexed approval audit trail plus live panel consensus configuration. */
export async function fetchDisputeApprovals(
  disputeId: string,
): Promise<DisputeApprovalsApi> {
  const res = await apiFetch(
    `${API_BASE_URL}/api/disputes/${encodeURIComponent(disputeId)}/approvals`,
  );
  if (!res.ok) throw await parseApiError(res, `Could not load dispute approvals (HTTP ${res.status})`);
  return (await res.json()) as DisputeApprovalsApi;
}

export interface DisputeEconomicsApi {
  bondAmount: string;
  maxActiveDisputesPerAddress: number;
  asset: string;
}

/** Admin-configured dispute bond and per-address active-dispute limit. */
export async function fetchDisputeEconomics(): Promise<DisputeEconomicsApi> {
  const res = await apiFetch(`${API_BASE_URL}/api/disputes/economics`);
  if (!res.ok) throw await parseApiError(res, `Could not load dispute economics (HTTP ${res.status})`);
  return (await res.json()) as DisputeEconomicsApi;
}

// ---------------------------------------------------------------------------
// Notifications (#66)
// ---------------------------------------------------------------------------

export interface NotificationApi {
  id: string;
  userId: string;
  jobId: string | null;
  type: "FUNDED" | "RELEASED" | "DISPUTED" | "RESOLVED";
  title: string;
  message: string;
  read: boolean;
  createdAt: string;
}

export interface NotificationsResponse {
  notifications: NotificationApi[];
  unreadCount: number;
}

/** Fetch user notifications (requires bearer token). */
export async function fetchNotifications(
  token: string,
  unreadOnly = false,
  signal?: AbortSignal,
): Promise<NotificationsResponse> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/notifications${unreadOnly ? "?unread=true" : ""}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      signal,
    },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not load notifications (HTTP ${res.status})`);
  return (await res.json()) as NotificationsResponse;
}

/** Mark a single notification as read. */
export async function markNotificationRead(
  token: string,
  notificationId: string,
): Promise<NotificationApi> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/notifications/${notificationId}/read`,
    {
      method: "PATCH",
      headers: { Authorization: `Bearer ${token}` },
    },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not mark notification as read (HTTP ${res.status})`);
  return (await res.json()) as NotificationApi;
}

/** Mark all notifications for the user as read. */
export async function markAllNotificationsRead(token: string): Promise<void> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/notifications/read-all`,
    {
      method: "PATCH",
      headers: { Authorization: `Bearer ${token}` },
    },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not mark all notifications as read (HTTP ${res.status})`);
}

// ---------------------------------------------------------------------------
// Freelancer Directory (#68)
// ---------------------------------------------------------------------------

export interface FreelancerApi {
  id: string;
  stellarAddress: string;
  displayName: string | null;
  bio: string | null;
  createdAt: string;
  averageScore: number;
  totalRatings: number;
  completedJobsCount: number;
  totalJobsCount: number;
}

export interface FreelancerListQuery {
  search?: string;
  sortBy?: "reputation" | "jobs" | "recent";
  sortOrder?: "asc" | "desc";
  page?: number;
  limit?: number;
}

export interface FreelancersResponse {
  freelancers: FreelancerApi[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

/** Build the `/api/users/freelancers` query string, omitting empty filters. */
export function buildFreelancersQuery(query: FreelancerListQuery = {}): string {
  const params = new URLSearchParams();
  if (query.search) params.set("search", query.search);
  if (query.sortBy) params.set("sortBy", query.sortBy);
  if (query.sortOrder) params.set("sortOrder", query.sortOrder);
  if (query.page !== undefined) params.set("page", String(query.page));
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

/** Fetch a page of freelancers from the directory. Throws on non-2xx response. */
export async function fetchFreelancers(
  query: FreelancerListQuery = {},
  signal?: AbortSignal,
): Promise<FreelancersResponse> {
  const res = await apiFetch(
    `${API_BASE_URL}/api/users/freelancers${buildFreelancersQuery(query)}`,
    { signal },
  );
  if (!res.ok) throw await parseApiError(res, `Could not load freelancers (HTTP ${res.status})`);
  const data = await res.json();
  if (Array.isArray(data)) {
    return {
      freelancers: data,
      total: data.length,
      page: 1,
      limit: data.length,
      totalPages: 1,
    };
  }
  return data as FreelancersResponse;
}

// ---------------------------------------------------------------------------
// Messaging (issue #64)
// ---------------------------------------------------------------------------

/**
 * A job-scoped message. `jobId` is the off-chain job id, not the escrow id, and
 * `sender` is included by the conversation endpoint so the view can tell the two
 * parties apart without a second lookup.
 */
export interface MessageApi {
  id: string;
  jobId: string;
  senderId: string;
  body: string;
  createdAt: string;
  /** Set once the recipient has read it; `null` means unread. */
  readAt: string | null;
  sender?: { stellarAddress: string; displayName?: string | null };
}

/** Unread counts for the authenticated user: a total, and one per job. */
export interface UnreadCounts {
  total: number;
  byJob: { jobId: string; count: number }[];
}

/**
 * Read a job's conversation. Only the job's two participants may call this; a
 * third party gets a 403 from the API.
 */
export async function fetchMessages(jobId: string, token: string): Promise<MessageApi[]> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/messages/${encodeURIComponent(jobId)}`,
    { headers: { Authorization: `Bearer ${token}` } },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not load the conversation (HTTP ${res.status})`);
  return (await res.json()) as MessageApi[];
}

/** Send a message to the job's other participant. */
export async function sendMessage(
  jobId: string,
  body: string,
  token: string,
): Promise<MessageApi> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/messages/${encodeURIComponent(jobId)}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ body }),
    },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not send the message (HTTP ${res.status})`);
  return (await res.json()) as MessageApi;
}

/** Mark the other party's messages in this job read; returns how many changed. */
export async function markMessagesRead(jobId: string, token: string): Promise<number> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/messages/${encodeURIComponent(jobId)}/read`,
    { method: "POST", headers: { Authorization: `Bearer ${token}` } },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not update read state (HTTP ${res.status})`);
  const { markedRead } = (await res.json()) as { markedRead: number };
  return markedRead;
}

/**
 * Exchange the bearer session for a short-lived, single-use SSE ticket (#510).
 * Keeps the long-lived JWT out of stream URLs, access logs, and proxies.
 */
export async function fetchStreamTicket(
  jobId: string,
  token: string,
): Promise<{ ticket: string; expiresInSeconds: number }> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/messages/${encodeURIComponent(jobId)}/stream-ticket`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not open the message stream (HTTP ${res.status})`);
  return (await res.json()) as { ticket: string; expiresInSeconds: number };
}

/** Build the SSE URL against the configured API origin with an opaque ticket. */
export function buildMessageStreamUrl(
  jobId: string,
  ticket: string,
  baseUrl: string = API_BASE_URL,
): string {
  const origin = baseUrl.replace(/\/+$/, "");
  return `${origin}/api/messages/${encodeURIComponent(jobId)}/stream?ticket=${encodeURIComponent(ticket)}`;
}

/** Total unread messages, plus one count per job, for the authenticated user. */
export async function fetchUnreadCounts(token: string): Promise<UnreadCounts> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/messages/unread`,
    { headers: { Authorization: `Bearer ${token}` } },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not load unread counts (HTTP ${res.status})`);
  return (await res.json()) as UnreadCounts;
}

// ---------------------------------------------------------------------------
// Milestone deliverables (issue #65)
// ---------------------------------------------------------------------------

/** Attach a deliverable to a milestone by milestone id. */
export async function uploadDeliverable(
  milestoneId: string,
  input: {
    fileName: string;
    fileUrl: string;
    fileSize?: number;
    fileType?: string;
    description?: string;
  },
  token: string,
): Promise<DeliverableApi> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/milestones/${encodeURIComponent(milestoneId)}/deliverables`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(input),
    },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not upload deliverable (HTTP ${res.status})`);
  return (await res.json()) as DeliverableApi;
}

/** Attach a deliverable to a milestone by job id and index. */
export async function uploadJobMilestoneDeliverable(
  jobId: string,
  milestoneIndex: number,
  input: {
    fileName: string;
    fileUrl: string;
    fileSize?: number;
    fileType?: string;
    description?: string;
  },
  token: string,
): Promise<DeliverableApi> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/jobs/${encodeURIComponent(jobId)}/milestones/${milestoneIndex}/deliverables`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(input),
    },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not upload deliverable (HTTP ${res.status})`);
  return (await res.json()) as DeliverableApi;
}

/** Fetch a milestone's deliverables by milestone id. */
export async function fetchMilestoneDeliverables(
  milestoneId: string,
  token: string,
): Promise<DeliverableApi[]> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/milestones/${encodeURIComponent(milestoneId)}/deliverables`,
    { headers: { Authorization: `Bearer ${token}` } },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not load deliverables (HTTP ${res.status})`);
  return (await res.json()) as DeliverableApi[];
}

/** Fetch a milestone's deliverables by job id and index. */
export async function fetchJobMilestoneDeliverables(
  jobId: string,
  milestoneIndex: number,
  token: string,
): Promise<DeliverableApi[]> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/jobs/${encodeURIComponent(jobId)}/milestones/${milestoneIndex}/deliverables`,
    { headers: { Authorization: `Bearer ${token}` } },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not load deliverables (HTTP ${res.status})`);
  return (await res.json()) as DeliverableApi[];
}

// ---------------------------------------------------------------------------
// Off-chain profile and notification preferences (issue #67)
// ---------------------------------------------------------------------------

export interface UserProfileApi {
  id: string;
  stellarAddress: string;
  displayName?: string | null;
  bio?: string | null;
  email?: string | null;
  notifyOnDispute?: boolean;
  notifyOnRelease?: boolean;
  notifyOnRefund?: boolean;
}

export interface UpdateUserProfileInput {
  displayName?: string;
  bio?: string;
  email?: string | null;
  notifyOnDispute?: boolean;
  notifyOnRelease?: boolean;
  notifyOnRefund?: boolean;
}

/** Read a public profile (and, for the owner, the notification preferences). */
export async function fetchUserProfile(
  address: string,
  signal?: AbortSignal,
): Promise<UserProfileApi | null> {
  const res = await apiFetch(`${API_BASE_URL}/api/users/${encodeURIComponent(address)}`, { signal });
  if (res.status === 404) return null;
  if (!res.ok) throw await parseApiError(res, `Could not fetch user profile (HTTP ${res.status})`);
  return (await res.json()) as UserProfileApi;
}

/** Update the authenticated user's profile and notification preferences. */
export async function updateUserProfile(
  input: UpdateUserProfileInput,
  token: string,
): Promise<UserProfileApi> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/users/me`,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(input),
    },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not update profile (HTTP ${res.status})`);
  return (await res.json()) as UserProfileApi;
}

/** Update a job's verification status (issue #314; admin authorization required). */
export async function verifyJob(
  jobId: string,
  data: { isVerified: boolean; verificationSource?: string | null },
  token: string,
): Promise<JobApi> {
  const res = await apiFetchWithAuth(
    undefined,
    `${API_BASE_URL}/api/jobs/${encodeURIComponent(jobId)}/verify`,
    {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(data),
    },
    token,
  );
  if (!res.ok) throw await parseApiError(res, `Could not update verification status (HTTP ${res.status})`);
  return (await res.json()) as JobApi;
}



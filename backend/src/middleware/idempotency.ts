/**
 * backend/src/middleware/idempotency.ts
 *
 * Idempotency middleware for mutation endpoints (issue #267, reworked for #488).
 *
 * Records are keyed on (authenticated user, HTTP method, canonical path, endpoint
 * scope, idempotency key) so the same key reused on a different route can never
 * replay an unrelated cached response. The payload hash is validated on reuse and
 * a mismatched payload returns 409 Conflict.
 *
 * Only final successful business responses (2xx) are cached; 4xx validation/auth
 * failures and 5xx errors are never cached so clients can retry after correcting
 * input. Concurrent duplicate requests are serialized through an in-flight lock so
 * the mutation executes once and all waiters receive the same result.
 *
 * Storage is bounded: expired records are pruned, the map is capped at
 * `maxEntries`, and the oldest entries are evicted when the cap is exceeded.
 * For multi-replica deployments a shared store can be supplied via `store`.
 */

import crypto from "node:crypto";
import type { Request, Response, NextFunction, RequestHandler } from "express";

export interface CachedResponse {
  statusCode: number;
  body: unknown;
  payloadHash: string;
  expiresAt: number;
}

export interface IdempotencyStore {
  get(key: string): Promise<CachedResponse | undefined> | CachedResponse | undefined;
  set(key: string, value: CachedResponse): Promise<void> | void;
  delete(key: string): Promise<void> | void;
}

export interface IdempotencyOptions {
  ttlMs?: number;
  /** Maximum number of records retained in the in-memory store. */
  maxEntries?: number;
  /** Optional shared/persistent store (e.g. Redis or Postgres backed). */
  store?: IdempotencyStore;
  /** Optional endpoint-specific scope appended to the cache key. */
  scope?: string;
  /** Statuses that are considered cacheable final business responses. */
  cacheableStatuses?: number[];
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEFAULT_MAX_ENTRIES = 10_000;
const DEFAULT_CACHEABLE_STATUSES = [200, 201, 202, 204];

interface InFlightEntry {
  payloadHash: string;
  promise: Promise<CachedResponse | null>;
  resolve: (value: CachedResponse | null) => void;
}

// Bounded in-memory cache for idempotency records
export const idempotencyCache = new Map<string, CachedResponse>();

// In-flight locks keyed by cache key
const inFlight = new Map<string, InFlightEntry>();

export function clearIdempotencyCache(): void {
  idempotencyCache.clear();
  inFlight.clear();
}

function pruneExpired(now: number): void {
  for (const [key, record] of idempotencyCache) {
    if (record.expiresAt <= now) {
      idempotencyCache.delete(key);
    }
  }
}

function enforceBounds(maxEntries: number, now: number): void {
  pruneExpired(now);
  while (idempotencyCache.size > maxEntries) {
    const oldestKey = idempotencyCache.keys().next().value;
    if (oldestKey === undefined) break;
    idempotencyCache.delete(oldestKey);
  }
}

function canonicalPath(req: Request): string {
  const raw = (req.originalUrl || req.url || req.path || "/").split("?")[0];
  // Normalize duplicate slashes and trailing slash (except root)
  let path = raw.replace(/\/{2,}/g, "/");
  if (path.length > 1 && path.endsWith("/")) {
    path = path.slice(0, -1);
  }
  return path || "/";
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

function hashPayload(body: unknown): string {
  return crypto.createHash("sha256").update(stableStringify(body ?? {})).digest("hex");
}

function resolveUser(req: Request, res: Response): string | null {
  const candidate =
    (res.locals.stellarAddress as string | undefined) ||
    (res.locals.userId as string | undefined) ||
    (res.locals.user as { id?: string; address?: string } | undefined)?.id ||
    (res.locals.user as { id?: string; address?: string } | undefined)?.address ||
    (req as Request & { user?: { id?: string; address?: string } }).user?.id ||
    (req as Request & { user?: { id?: string; address?: string } }).user?.address;
  return candidate && typeof candidate === "string" && candidate.trim() ? candidate.trim() : null;
}

function buildCacheKey(
  user: string,
  req: Request,
  key: string,
  scope: string | undefined,
): string {
  const method = (req.method || "GET").toUpperCase();
  const path = canonicalPath(req);
  const scopePart = scope ? `:${scope}` : "";
  return `${user}:${method}:${path}${scopePart}:${key}`;
}

/**
 * Creates an idempotency middleware handler.
 *
 * Must be mounted AFTER authentication/authorization middleware so that
 * `res.locals.stellarAddress` (or `res.locals.userId`) is populated and records
 * are scoped per authenticated user. Unauthenticated callers are rejected with
 * 401 and cannot consume keys or replay responses.
 */
export function idempotency(options: IdempotencyOptions = {}): RequestHandler {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const cacheableStatuses = new Set(options.cacheableStatuses ?? DEFAULT_CACHEABLE_STATUSES);
  const scope = options.scope;

  const store: IdempotencyStore = options.store ?? {
    get: (k) => idempotencyCache.get(k),
    set: (k, v) => {
      idempotencyCache.set(k, v);
      enforceBounds(maxEntries, Date.now());
    },
    delete: (k) => {
      idempotencyCache.delete(k);
    },
  };

  return async (req: Request, res: Response, next: NextFunction) => {
    const rawKey = req.header("idempotency-key");
    if (!rawKey || typeof rawKey !== "string" || !rawKey.trim()) {
      return next();
    }

    const user = resolveUser(req, res);
    if (!user) {
      return res.status(401).json({
        error: {
          code: "IDEMPOTENCY_UNAUTHENTICATED",
          message: "Authentication is required to use idempotency keys",
        },
      });
    }

    const key = rawKey.trim();
    const cacheKey = buildCacheKey(user, req, key, scope);
    const payloadHash = hashPayload(req.body);
    const now = Date.now();

    const cached = await store.get(cacheKey);
    if (cached && now < cached.expiresAt) {
      if (cached.payloadHash !== payloadHash) {
        return res.status(409).json({
          error: {
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency key already used with different request parameters",
          },
        });
      }

      res.setHeader("Idempotent-Replay", "true");
      return res.status(cached.statusCode).json(cached.body);
    }
    if (cached && now >= cached.expiresAt) {
      await store.delete(cacheKey);
    }

    // Concurrent duplicate handling: wait for the in-flight request to finish.
    const existing = inFlight.get(cacheKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        return res.status(409).json({
          error: {
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency key already in use with different request parameters",
          },
        });
      }
      const result = await existing.promise;
      if (result) {
        res.setHeader("Idempotent-Replay", "true");
        return res.status(result.statusCode).json(result.body);
      }
      // Original request failed without a cacheable response; let this one proceed.
    }

    let resolveInFlight!: (value: CachedResponse | null) => void;
    const promise = new Promise<CachedResponse | null>((resolve) => {
      resolveInFlight = resolve;
    });
    const entry: InFlightEntry = { payloadHash, promise, resolve: resolveInFlight };
    inFlight.set(cacheKey, entry);

    const releaseInFlight = (value: CachedResponse | null) => {
      if (inFlight.get(cacheKey) === entry) {
        inFlight.delete(cacheKey);
      }
      resolveInFlight(value);
    };

    // Intercept response methods to cache result
    const originalJson = res.json.bind(res);
    const originalSend = res.send.bind(res);

    let responseCached = false;

    const saveCache = (body: unknown) => {
      if (responseCached) return;
      responseCached = true;

      if (cacheableStatuses.has(res.statusCode)) {
        const record: CachedResponse = {
          statusCode: res.statusCode,
          body,
          payloadHash,
          expiresAt: Date.now() + ttlMs,
        };
        void Promise.resolve(store.set(cacheKey, record)).catch(() => {
          /* ignore store failures */
        });
        releaseInFlight(record);
      } else {
        // 4xx/5xx or non-cacheable status: do not cache, release waiters so they can retry.
        releaseInFlight(null);
      }
    };

    res.json = (body: unknown) => {
      saveCache(body);
      return originalJson(body);
    };

    res.send = (body: unknown) => {
      try {
        const parsed = typeof body === "string" ? JSON.parse(body) : body;
        saveCache(parsed);
      } catch {
        saveCache(body);
      }
      return originalSend(body);
    };

    // Ensure the in-flight lock is released if the connection closes without a response.
    res.on("close", () => {
      if (!responseCached) {
        responseCached = true;
        releaseInFlight(null);
      }
    });

    next();
  };
}

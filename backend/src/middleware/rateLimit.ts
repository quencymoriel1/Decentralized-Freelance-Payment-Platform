import rateLimit from "express-rate-limit";
import type { Store } from "express-rate-limit";

/**
 * A limiter for the wallet-auth endpoints (issue #44).
 *
 * `app.ts` applies one global limiter (100/min/IP) to every route. That is too
 * loose for `GET /api/users/challenge` and `POST /api/users/auth`: issuing a
 * nonce writes to the database, and a signature attempt is the endpoint an
 * attacker scripts. The global cap alone let one IP trigger 100 nonce writes —
 * or make 100 signature attempts — every minute.
 *
 * Each call returns a *new* limiter, so mount one per route: the counters are
 * then independent and exhausting the challenge budget cannot lock a user out
 * of the auth call that completes the flow.
 *
 * The response is JSON (`{ error }`) like the rest of the API; the library's
 * default is a bare-text "Too many requests", which a client parsing errors
 * would not understand.
 *
 * Shared store (issues #234, #487):
 * In multi-replica deployments, pass a Redis-backed `Store` via `options.store`
 * so that every limiter instance (challenge, auth, and any future auth-flow
 * limiter) shares one distributed counter. Distinct limiter instances created
 * with the same store object share counters, so limits are enforced across
 * replicas and survive process restarts. Callers must pass the store to *every*
 * auth-flow limiter; omitting it silently falls back to express-rate-limit's
 * in-memory store, which multiplies limits by replica count and resets on
 * restart.
 *
 * Safe fallback when Redis is unavailable:
 * If no store is supplied (e.g. local development without Redis), the limiter
 * uses express-rate-limit's in-memory store. In production configuration a
 * shared store should always be supplied. If the Redis store is supplied but
 * Redis becomes unreachable at runtime, the store's operations fail; the
 * limiter is configured so that such failures do not crash the request path —
 * the request is allowed through (fail-open) rather than blocking all auth
 * traffic. Operators should treat Redis outages as a degradation of
 * brute-force protection and monitor for them.
 */
export function createAuthRateLimiter(options: {
  windowMs: number;
  max: number;
  store?: Store;
}) {
  return rateLimit({
    windowMs: options.windowMs,
    max: options.max,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: {
        code: "RATE_LIMIT_EXCEEDED",
        message: "Too many authentication attempts. Try again later.",
      },
    },
    store: options.store,
    // Fail safely: if the backing store (e.g. Redis) errors, allow the request
    // rather than rejecting all auth traffic. Rate limiting degrades, but the
    // service stays available.
    passOnStoreError: true,
  });
}
/**
 * metricsAuth.ts
 *
 * Protects the Prometheus /metrics endpoint via HTTP Basic Auth or Bearer Token (issue #305).
 * Configured via METRICS_USER, METRICS_PASSWORD, or METRICS_TOKEN.
 */

import { createHash, timingSafeEqual } from "crypto";
import type { RequestHandler } from "express";
import { config } from "../config";

/**
 * Constant-time string comparison using fixed-length SHA-256 digests so that
 * differing input lengths do not leak timing information.
 */
function safeEqual(a: string, b: string): boolean {
  const digestA = createHash("sha256").update(a, "utf8").digest();
  const digestB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(digestA, digestB);
}

export function metricsAuth(): RequestHandler {
  return (req, res, next) => {
    const user = config.METRICS_USER;
    const password = config.METRICS_PASSWORD;
    const token = config.METRICS_TOKEN;

    // Credentials must never be supplied via query string (they leak into
    // logs, proxies and referrers). Reject explicitly.
    if (req.query && Object.prototype.hasOwnProperty.call(req.query, "token")) {
      res.setHeader("WWW-Authenticate", 'Basic realm="Prometheus Metrics"');
      return res.status(401).send("Unauthorized: Query-string credentials are not accepted\n");
    }

    // Fail closed by default: an unauthenticated /metrics endpoint would
    // expose operational internals. Only an explicit opt-in flag, and never in
    // production, allows unauthenticated access.
    if (!user && !password && !token) {
      const allowUnauthenticated =
        config.NODE_ENV !== "production" &&
        String(config.ALLOW_UNAUTHENTICATED_METRICS ?? "").toLowerCase() === "true";
      if (allowUnauthenticated) {
        return next();
      }
      res.setHeader("WWW-Authenticate", 'Basic realm="Prometheus Metrics"');
      return res.status(503).send("Metrics endpoint authentication is not configured\n");
    }

    const authHeader = req.headers.authorization;

    // Check bearer token if configured (Authorization header only)
    if (token && authHeader && authHeader.startsWith("Bearer ")) {
      const provided = authHeader.slice(7);
      if (safeEqual(provided, token)) {
        return next();
      }
    }

    // Check basic auth if configured
    if (user && password && authHeader && authHeader.startsWith("Basic ")) {
      try {
        const credentials = Buffer.from(authHeader.slice(6), "base64").toString("utf8");
        const colonIndex = credentials.indexOf(":");
        if (colonIndex !== -1) {
          const u = credentials.slice(0, colonIndex);
          const p = credentials.slice(colonIndex + 1);
          if (safeEqual(u, user) && safeEqual(p, password)) {
            return next();
          }
        }
      } catch {
        // Bad base64
      }
    }

    res.setHeader("WWW-Authenticate", 'Basic realm="Prometheus Metrics"');
    return res.status(401).send("Unauthorized: Invalid metrics credentials\n");
  };
}

/**
 * metrics.ts route
 *
 * Prometheus scrape endpoint GET /metrics (issue #305).
 *
 * Authentication is delegated entirely to the hardened `metricsAuth`
 * middleware (issue #490): credentials are accepted only via the
 * Authorization header, missing credentials fail closed, and query-string
 * tokens are never read or logged.
 */

import { Router } from "express";
import { register, collectDynamicMetrics } from "../lib/metrics";
import { metricsAuth } from "../middleware/metricsAuth";

export const metricsRouter = Router();

metricsRouter.get("/", metricsAuth(), async (_req, res, next) => {
  try {
    await collectDynamicMetrics();
    res.setHeader("Content-Type", register.contentType);
    const output = await register.metrics();
    res.send(output);
  } catch (err) {
    next(err);
  }
});
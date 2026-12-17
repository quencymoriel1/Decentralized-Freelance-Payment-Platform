/**
 * metrics.ts
 *
 * Prometheus metrics registry and instruments (issue #305).
 * Exposes standard RED metrics (Rate, Errors, Duration), Node.js runtime metrics,
 * and custom gauges for indexer cursor height, ledger sync lag, and dead-letter count.
 */

import client from "prom-client";
import type { RequestHandler } from "express";
import { prisma } from "../db";
import {
  recordApiRequestSample,
  recordIndexerLagSample,
  recordWebVitalSample,
} from "./slo";

export const register = new client.Registry();

// Enable standard Node.js process metrics (cpu, memory, event loop lag, active handles)
client.collectDefaultMetrics({ register, prefix: "freelance_" });

// RED: Rate, Errors, Duration
export const httpRequestDurationSeconds = new client.Histogram({
  name: "freelance_http_request_duration_seconds",
  help: "Duration of HTTP requests in seconds",
  labelNames: ["method", "route", "status_code"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [register],
});

export const httpRequestsTotal = new client.Counter({
  name: "freelance_http_requests_total",
  help: "Total number of HTTP requests processed",
  labelNames: ["method", "route", "status_code"] as const,
  registers: [register],
});

// Custom Gauges for Indexer Observability
export const indexerCursorLedgerHeight = new client.Gauge({
  name: "freelance_indexer_cursor_ledger_height",
  help: "The latest ledger height scanned by the indexer cursor",
  registers: [register],
});

export const indexerSyncLagLedgers = new client.Gauge({
  name: "freelance_indexer_sync_lag_ledgers",
  help: "Difference between the Soroban RPC chain tip and the indexer cursor ledger",
  registers: [register],
});

export const indexerDeadLetterCount = new client.Gauge({
  name: "freelance_indexer_dead_letter_count",
  help: "Total number of failed unhandled contract events recorded in IndexerDeadLetter",
  registers: [register],
});

// Webhook delivery metrics (issue #560)
export const webhookDeliveryDurationSeconds = new client.Histogram({
  name: "freelance_webhook_delivery_duration_seconds",
  help: "Duration of webhook delivery attempts in seconds",
  labelNames: ["event", "result"] as const,
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers: [register],
});

export const webhookDeliveriesTotal = new client.Counter({
  name: "freelance_webhook_deliveries_total",
  help: "Total webhook deliveries by event and result",
  labelNames: ["event", "result"] as const,
  registers: [register],
});

// Browser Web Vitals (issue #560). Labels are bounded and contain no PII.
export const frontendWebVitals = new client.Histogram({
  name: "freelance_frontend_web_vitals",
  help: "Browser Web Vitals reported by the frontend (LCP/INP/CLS/TTFB)",
  labelNames: ["metric", "route"] as const,
  buckets: [0.01, 0.05, 0.1, 0.2, 0.5, 1, 2.5, 4, 8, 15, 30],
  registers: [register],
});

export const frontendApiRequestDurationSeconds = new client.Histogram({
  name: "freelance_frontend_api_request_duration_seconds",
  help: "Browser-observed API request duration in seconds",
  labelNames: ["method", "route", "status_class"] as const,
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [register],
});

export const frontendApiRequestsTotal = new client.Counter({
  name: "freelance_frontend_api_requests_total",
  help: "Browser-observed API requests by method, route and status class",
  labelNames: ["method", "route", "status_class"] as const,
  registers: [register],
});

// SLO alert outcomes (issue #560)
export const sloAlertsTotal = new client.Counter({
  name: "freelance_slo_alerts_total",
  help: "SLO alert evaluations by SLO id and outcome (sent/suppressed/resolved)",
  labelNames: ["slo", "outcome"] as const,
  registers: [register],
});

export const dbConnectionStatus = new client.Gauge({
  name: "freelance_db_connection_status",
  help: "Database connection status (1 = healthy, 0 = unreachable)",
  registers: [register],
});

// Scheduled cleanup retention observability (issue #554)
export const cleanupDeletedRowsTotal = new client.Counter({
  name: "freelance_cleanup_deleted_rows_total",
  help: "Total rows deleted by the scheduled cleanup job by target table",
  labelNames: ["target"] as const,
  registers: [register],
});

export function recordCleanupDeletedRows(target: string, count: number): void {
  if (count > 0) cleanupDeletedRowsTotal.inc({ target }, count);
}

// Reconciliation and retention observability (issues #503, #504)
export const reconciliationLastRunTimestampSeconds = new client.Gauge({
  name: "freelance_reconciliation_last_run_timestamp_seconds",
  help: "Unix timestamp of the last completed reconciliation run",
  registers: [register],
});

export const reconciliationMismatchCount = new client.Gauge({
  name: "freelance_reconciliation_mismatch_count",
  help: "Number of discrepancies detected by the last reconciliation run",
  registers: [register],
});

export const reconciliationLastRunAgeSeconds = new client.Gauge({
  name: "freelance_reconciliation_last_run_age_seconds",
  help: "Age in seconds of the last completed reconciliation run",
  registers: [register],
});

export const indexerRetentionGapLedgers = new client.Gauge({
  name: "freelance_indexer_retention_gap_ledgers",
  help: "Number of ledgers the indexer fell behind the RPC retention window",
  registers: [register],
});

export function setReconciliationMetrics(data: {
  lastRunAt?: Date | string | number | null;
  mismatchCount?: number;
  repairedCount?: number;
  now?: Date;
}): void {
  if (data.lastRunAt !== undefined && data.lastRunAt !== null) {
    const millis = new Date(data.lastRunAt).getTime();
    if (!Number.isNaN(millis)) {
      reconciliationLastRunTimestampSeconds.set(Math.floor(millis / 1000));
      reconciliationLastRunAgeSeconds.set(
        Math.max(0, ((data.now ?? new Date()).getTime() - millis) / 1000),
      );
    }
  }
  if (data.mismatchCount !== undefined) {
    reconciliationMismatchCount.set(Math.max(0, data.mismatchCount));
  }
}

/**
 * Update indexer metrics directly from the indexer loop or alert checks.
 */
export function setIndexerMetrics(data: {
  cursorLedger?: number;
  latestLedger?: number;
  lag?: number;
  deadLetterCount?: number;
}): void {
  if (data.cursorLedger !== undefined) {
    indexerCursorLedgerHeight.set(data.cursorLedger);
  }
  if (data.lag !== undefined) {
    indexerSyncLagLedgers.set(Math.max(0, data.lag));
  } else if (data.latestLedger !== undefined && data.cursorLedger !== undefined) {
    indexerSyncLagLedgers.set(Math.max(0, data.latestLedger - data.cursorLedger));
  }
  if (data.deadLetterCount !== undefined) {
    indexerDeadLetterCount.set(data.deadLetterCount);
  }
  const lagValue =
    data.lag !== undefined
      ? Math.max(0, data.lag)
      : data.latestLedger !== undefined && data.cursorLedger !== undefined
        ? Math.max(0, data.latestLedger - data.cursorLedger)
        : undefined;
  if (lagValue !== undefined) recordIndexerLagSample(lagValue);
}

/** Record a webhook delivery attempt for Prometheus and SLO evaluation. */
export function recordWebhookDeliveryMetrics(
  event: string,
  success: boolean,
  durationMs: number,
): void {
  const safeEvent = event.slice(0, 64) || "unknown";
  const result = success ? "success" : "failure";
  webhookDeliveriesTotal.inc({ event: safeEvent, result });
  webhookDeliveryDurationSeconds.observe({ event: safeEvent, result }, durationMs / 1000);
}

/** Record browser-observed API timing (no PII; route is normalized). */
export function recordFrontendApiTiming(data: {
  method: string;
  route: string;
  durationMs: number;
  statusCode?: number;
  ok?: boolean;
}): void {
  const method = data.method.toUpperCase().slice(0, 10) || "GET";
  const route = data.route.slice(0, 120) || "/";
  const statusClass =
    data.statusCode && data.statusCode > 0
      ? `${Math.floor(data.statusCode / 100)}xx`
      : data.ok === false
        ? "network_error"
        : "unknown";
  frontendApiRequestsTotal.inc({ method, route, status_class: statusClass });
  frontendApiRequestDurationSeconds.observe(
    { method, route, status_class: statusClass },
    Math.max(0, data.durationMs) / 1000,
  );
  recordApiRequestSample(Math.max(0, data.durationMs), data.statusCode ?? (data.ok === false ? 500 : 200));
}

/** Record one sampled browser Web Vital. Route is sanitized by the route. */
export function recordWebVitalMetric(metric: string, value: number, route: string): void {
  const safeMetric = metric.toUpperCase().slice(0, 16);
  const safeRoute = route.slice(0, 120) || "/";
  frontendWebVitals.observe({ metric: safeMetric, route: safeRoute }, value);
  recordWebVitalSample(safeMetric, value);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs = 1000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error("DB query timed out")), timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
    }),
  ]);
}

/**
 * Collect dynamic gauges before scraping /metrics.
 */
export async function collectDynamicMetrics(): Promise<void> {
  // 1. Indexer cursor height
  try {
    if (typeof prisma?.indexerCursor?.findUnique === "function") {
      const cursor = await withTimeout(prisma.indexerCursor.findUnique({ where: { id: "main" } }));
      if (cursor) {
        indexerCursorLedgerHeight.set(cursor.lastLedger);
      }
    }
  } catch {
    // Ignore db read error
  }

  // 2. Dead-letter count
  try {
    if (typeof prisma?.indexerDeadLetter?.count === "function") {
      const deadLetters = await withTimeout(prisma.indexerDeadLetter.count());
      indexerDeadLetterCount.set(deadLetters);
    }
  } catch {
    // Ignore db read error
  }

  // 3. Reconciliation freshness/mismatch gauges (#503)
  try {
    if (typeof prisma?.reconciliationRun?.findFirst === "function") {
      const run = await withTimeout(
        prisma.reconciliationRun.findFirst({ orderBy: { startedAt: "desc" } }),
        1000,
      );
      if (run) {
        setReconciliationMetrics({
          lastRunAt: run.finishedAt ?? run.startedAt,
          mismatchCount: run.mismatchCount,
        });
      }
    }
  } catch {
    // Ignore db read error
  }

  // 4. Database connectivity
  try {
    if (typeof prisma?.$queryRaw === "function") {
      await withTimeout(prisma.$queryRaw`SELECT 1`);
      dbConnectionStatus.set(1);
    }
  } catch {
    dbConnectionStatus.set(0);
  }
}

/**
 * Express middleware tracking request counts, HTTP status codes, and latency histograms.
 */
export function metricsMiddleware(): RequestHandler {
  return (req, res, next) => {
    // Skip measuring the /metrics scrape endpoint itself
    if (req.path === "/metrics") {
      return next();
    }

    const startedAt = process.hrtime.bigint();
    res.on("finish", () => {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      const durationSec = durationMs / 1000;
      const route = req.baseUrl || req.route?.path
        ? `${req.baseUrl || ""}${req.route?.path || ""}`
        : req.path || "unknown";
      const statusCode = String(res.statusCode);
      const method = req.method;

      httpRequestsTotal.inc({ method, route, status_code: statusCode });
      httpRequestDurationSeconds.observe(
        { method, route, status_code: statusCode },
        Number(durationSec.toFixed(6)),
      );
      recordApiRequestSample(durationMs, res.statusCode);
    });
    next();
  };
}

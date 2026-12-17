/**
 * webhooks.ts
 *
 * Real-time event notifications for external systems (issue #313).
 *
 * Dispatches signed HMAC-SHA256 HTTP POST payloads to active subscriber URLs
 * with exponential backoff and persistent retry worker / dead-letter queue (issue #379).
 *
 * Issue #493: delivery is decoupled from indexer processing. `dispatchWebhooksForEvent`
 * only enqueues durable delivery jobs (no inline network I/O, no inline sleeps); a
 * background worker with bounded concurrency performs the actual HTTP attempts with
 * per-attempt timeouts (AbortSignal), response body limits and an overall job timeout.
 *
 * Issue #494: delivery rows never persist the subscription secret in plaintext. Every
 * delivery carries a stable `deliveryId` and `timestamp`; the signature is computed over
 * `timestamp + "." + deliveryId + "." + body` (see `computeSignedWebhookSignature`).
 * Retries reuse the same `deliveryId` so subscribers can deduplicate. Retry processing is
 * protected by a DB lease (`lockedBy` / `lockedUntil`) so concurrent replicas cannot
 * double-deliver the same attempt.
 *
 * Signature verification (for subscribers):
 *   header `X-Webhook-Signature`: hex HMAC-SHA256(secret, `${timestamp}.${deliveryId}.${rawBody}`)
 *   header `X-Webhook-Timestamp`: unix epoch seconds (string)
 *   header `X-Webhook-Delivery-Id`: stable delivery identifier (reused across retries)
 *   header `X-Webhook-Event`: event name
 *   Replay window: reject requests whose timestamp is more than 300 seconds (5 minutes)
 *   away from local time, and deduplicate on `X-Webhook-Delivery-Id`.
 */

import crypto from "node:crypto";
import { prisma } from "../db";
import { recordWebhookDeliveryMetrics } from "./metrics";
import { recordWebhookSample } from "./slo";

export interface WebhookPayload {
  event: string;
  timestamp: string;
  data: Record<string, unknown>;
}

/** Replay window (seconds) documented for subscribers. */
export const WEBHOOK_REPLAY_WINDOW_SECONDS = 300;

/** Default per-attempt fetch timeout. */
export const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

/** Default overall job timeout (covers all attempts of a single delivery job). */
export const DEFAULT_JOB_TIMEOUT_MS = 30_000;

/** Default maximum response body size (bytes) read from a subscriber. */
export const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;

/** Default lease duration for a claimed delivery row (ms). */
export const DEFAULT_LEASE_MS = 60_000;

/** Default bounded concurrency for the delivery worker. */
export const DEFAULT_WORKER_CONCURRENCY = 5;

/**
 * Computes an HMAC-SHA256 signature for a payload string using the given secret.
 * Legacy scheme (body only) — retained for backwards compatibility.
 */
export function computeWebhookSignature(payload: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

/**
 * Computes the canonical signed string for a delivery:
 *   `${timestamp}.${deliveryId}.${body}`
 */
export function buildSignedPayloadString(
  timestamp: string,
  deliveryId: string,
  body: string,
): string {
  return `${timestamp}.${deliveryId}.${body}`;
}

/**
 * Computes the HMAC-SHA256 signature over timestamp + deliveryId + body.
 * Subscribers must verify using the same scheme and enforce the replay window.
 */
export function computeSignedWebhookSignature(
  timestamp: string,
  deliveryId: string,
  body: string,
  secret: string,
): string {
  return crypto
    .createHmac("sha256", secret)
    .update(buildSignedPayloadString(timestamp, deliveryId, body))
    .digest("hex");
}

/** Generates a stable, unique delivery identifier. */
export function generateDeliveryId(): string {
  if (typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return crypto.randomBytes(16).toString("hex");
}

/**
 * Redacts secret-like values from a string (used for logs and admin output).
 */
export function redactSecret(value: unknown): string {
  const str = typeof value === "string" ? value : String(value ?? "");
  if (!str) return "";
  return "[REDACTED]";
}

/** Redacts any secret fields from an arbitrary object before logging/returning. */
export function redactSecrets<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (/secret|token|password|signature/i.test(key)) {
      out[key] = "[REDACTED]";
    } else {
      out[key] = value;
    }
  }
  return out;
}

export interface DeliveryResult {
  attempt: number;
  success: boolean;
  statusCode?: number;
  error?: string;
  deliveryId?: string;
  timestamp?: string;
}

export interface DeliveryOptions {
  maxRetries?: number;
  initialDelayMs?: number;
  backoffFactor?: number;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  /** Per-attempt fetch timeout in ms (AbortSignal). */
  fetchTimeoutMs?: number;
  /** Overall job timeout in ms across all attempts. */
  jobTimeoutMs?: number;
  /** Maximum response body bytes to read. */
  maxResponseBytes?: number;
  /** Stable delivery id; generated if omitted. Reused across retries. */
  deliveryId?: string;
  /** Timestamp (unix seconds string) used in the signature; generated if omitted. */
  timestamp?: string;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Reads a response body up to `maxBytes`, cancelling the stream if exceeded.
 */
async function readBoundedBody(
  response: Response,
  maxBytes: number,
): Promise<string> {
  if (!response.body || typeof response.body.getReader !== "function") {
    try {
      const text = await response.text();
      return text.length > maxBytes ? text.slice(0, maxBytes) : text;
    } catch {
      return "";
    }
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let result = "";

  try {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        received += value.byteLength;
        if (received > maxBytes) {
          result += decoder.decode(value.slice(0, Math.max(0, maxBytes - (received - value.byteLength))));
          try {
            await reader.cancel();
          } catch {
            /* ignore */
          }
          break;
        }
        result += decoder.decode(value, { stream: true });
      }
    }
    result += decoder.decode();
  } catch {
    /* ignore body read errors */
  }

  return result;
}

/**
 * Delivers a signed payload to a subscriber URL, retrying with exponential
 * backoff if the endpoint is unreachable or returns a non-2xx status.
 *
 * Each attempt is bounded by `fetchTimeoutMs` via AbortSignal, and the whole
 * job is bounded by `jobTimeoutMs`. The same `deliveryId`/`timestamp` are reused
 * across attempts so subscribers can deduplicate retries.
 */
export async function deliverWebhookWithRetry(
  url: string,
  payload: string,
  secret: string,
  event: string,
  options: DeliveryOptions = {},
): Promise<DeliveryResult> {
  const maxRetries = options.maxRetries ?? 3;
  const initialDelay = options.initialDelayMs ?? 1000;
  const backoffFactor = options.backoffFactor ?? 2;
  const fetcher = options.fetchFn ?? fetch;
  const sleeper = options.sleepFn ?? defaultSleep;
  const fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const jobTimeoutMs = options.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  const deliveryId = options.deliveryId ?? generateDeliveryId();
  const timestamp = options.timestamp ?? String(Math.floor(Date.now() / 1000));
  const signature = computeSignedWebhookSignature(timestamp, deliveryId, payload, secret);

  const startedAt = Date.now();
  const jobDeadline = startedAt + jobTimeoutMs;

  let lastError: string | undefined;
  let lastStatus: number | undefined;
  const finish = (result: DeliveryResult): DeliveryResult => {
    recordWebhookDeliveryMetrics(event, result.success, Date.now() - startedAt);
    recordWebhookSample(result.success);
    return { ...result, deliveryId, timestamp };
  };

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const remaining = jobDeadline - Date.now();
    if (remaining <= 0) {
      lastError = lastError ?? "Job timeout exceeded";
      break;
    }

    const attemptTimeout = Math.min(fetchTimeoutMs, remaining);
    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => {
      controller.abort(new Error(`Webhook fetch timed out after ${attemptTimeout}ms`));
    }, attemptTimeout);
    if (typeof (timeoutHandle as any).unref === "function") {
      (timeoutHandle as any).unref();
    }

    try {
      const response = await fetcher(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Signature-SHA256": signature,
          "X-Webhook-Signature": signature,
          "X-Webhook-Timestamp": timestamp,
          "X-Webhook-Delivery-Id": deliveryId,
          "X-Freelance-Event": event,
          "X-Webhook-Event": event,
          "User-Agent": "Stellar-Freelance-Webhooks/1.0",
        },
        body: payload,
        signal: controller.signal,
      });

      lastStatus = response.status;
      // Drain a bounded amount of the body so the connection can be released.
      try {
        await readBoundedBody(response, maxResponseBytes);
      } catch {
        /* ignore */
      }

      if (response.ok) {
        return finish({ attempt, success: true, statusCode: response.status });
      }

      lastError = `HTTP ${response.status} ${response.statusText}`;
    } catch (err: unknown) {
      if (controller.signal.aborted) {
        lastError = `Webhook fetch timed out after ${attemptTimeout}ms`;
      } else {
        lastError = err instanceof Error ? err.message : String(err);
      }
    } finally {
      clearTimeout(timeoutHandle);
    }

    if (attempt < maxRetries) {
      const delay = initialDelay * Math.pow(backoffFactor, attempt - 1);
      const remainingAfter = jobDeadline - Date.now();
      if (remainingAfter <= 0) {
        lastError = lastError ?? "Job timeout exceeded";
        break;
      }
      await sleeper(Math.min(delay, remainingAfter));
    }
  }

  return finish({
    attempt: maxRetries,
    success: false,
    statusCode: lastStatus,
    error: lastError,
  });
}

export interface WebhookSubscriptionRecord {
  id: string;
  url: string;
  secret: string;
  events: string[];
  isActive: boolean;
}

export interface WebhookDeliveryRecord {
  id: string;
  deliveryId?: string | null;
  subscriptionId?: string | null;
  url: string;
  /** Never persisted in plaintext; present only on in-memory records. */
  secret?: string;
  event: string;
  payload: string;
  status: "PENDING_RETRY" | "SUCCESS" | "DEAD_LETTER";
  attempts: number;
  maxAttempts: number;
  nextRetryAt: Date;
  responseCode?: number | null;
  lastError?: string | null;
  lockedBy?: string | null;
  lockedUntil?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface WebhookStore {
  webhookSubscription?: {
    findMany: (args: { where: { isActive: boolean } }) => Promise<WebhookSubscriptionRecord[]>;
    findUnique?: (args: { where: { id: string } }) => Promise<WebhookSubscriptionRecord | null>;
  };
  webhookDelivery?: {
    create: (args: { data: any }) => Promise<any>;
    findMany: (args: { where: any; take?: number; orderBy?: any }) => Promise<any[]>;
    update: (args: { where: { id: string }; data: any }) => Promise<any>;
    updateMany?: (args: { where: any; data: any }) => Promise<{ count: number }>;
  };
}

/**
 * Resolves the subscription secret at delivery time. Secrets are never stored on
 * delivery rows; they are looked up from the active subscription record.
 */
async function resolveSubscriptionSecret(
  store: WebhookStore,
  subscriptionId: string | null | undefined,
): Promise<string | null> {
  if (!subscriptionId) return null;
  if (!store?.webhookSubscription?.findUnique) return null;
  try {
    const sub = await store.webhookSubscription.findUnique({ where: { id: subscriptionId } });
    return sub?.secret ?? null;
  } catch (err) {
    console.error("[webhooks] failed to resolve subscription secret:", redactSecret(err));
    return null;
  }
}

/**
 * Enqueues durable delivery jobs for an event to all active matching subscriptions.
 *
 * Issue #493: this function performs NO network I/O and NO retry sleeps. It only
 * persists delivery rows (status PENDING_RETRY, attempts 0) so the indexer can
 * continue immediately. The background worker (`startWebhookRetryWorker` /
 * `processPendingWebhookDeliveries`) performs the actual HTTP attempts.
 *
 * Issue #494: the subscription secret is never written to the delivery row; the
 * row carries a stable `deliveryId` and `timestamp` used for signing and dedup.
 */
export async function dispatchWebhooksForEvent(
  event: string,
  data: Record<string, unknown>,
  store: WebhookStore = prisma,
  deliveryOptions: DeliveryOptions = {},
): Promise<void> {
  if (!store?.webhookSubscription?.findMany) return;

  let subscriptions: WebhookSubscriptionRecord[] = [];
  try {
    subscriptions = await store.webhookSubscription.findMany({
      where: { isActive: true },
    });
  } catch (err) {
    console.error("[webhooks] failed to query active subscriptions:", redactSecret(err));
    return;
  }

  if (!subscriptions || subscriptions.length === 0) return;

  const matching = subscriptions.filter((sub) => {
    if (!sub.events || sub.events.length === 0 || sub.events.includes("*")) {
      return true;
    }
    const normalized = event.replace(/_/g, ".");
    return sub.events.includes(event) || sub.events.includes(normalized);
  });

  if (matching.length === 0) return;

  const timestamp = deliveryOptions.timestamp ?? String(Math.floor(Date.now() / 1000));
  const payloadObject: WebhookPayload = {
    event,
    timestamp: new Date(Number(timestamp) * 1000).toISOString(),
    data,
  };
  const payloadString = JSON.stringify(payloadObject);

  const maxAttempts = (deliveryOptions.maxRetries ?? 3) + 1;

  // Enqueue durable jobs only — no inline delivery, no sleeps.
  await Promise.allSettled(
    matching.map(async (sub) => {
      if (!store.webhookDelivery?.create) return;
      const deliveryId = deliveryOptions.deliveryId ?? generateDeliveryId();
      try {
        await store.webhookDelivery.create({
          data: {
            deliveryId,
            subscriptionId: sub.id,
            url: sub.url,
            event,
            payload: payloadString,
            status: "PENDING_RETRY",
            attempts: 0,
            maxAttempts,
            nextRetryAt: new Date(),
            responseCode: null,
            lastError: null,
            lockedBy: null,
            lockedUntil: null,
          },
        });
      } catch (err) {
        console.error(
          `[webhooks] failed to enqueue delivery for subscription ${sub.id}:`,
          redactSecret(err),
        );
      }
    }),
  );
}

export interface ProcessDeliveriesOptions extends DeliveryOptions {
  maxAttempts?: number;
  /** Identifier for this worker replica, used for lease ownership. */
  workerId?: string;
  /** Lease duration in ms. */
  leaseMs?: number;
  /** Maximum number of deliveries processed concurrently. */
  concurrency?: number;
}

/**
 * Retries failed webhook deliveries with exponential backoff and dead-letter queue (issue #379).
 *
 * Issue #493: each attempt is bounded by fetch/job timeouts; retries are persisted
 * (nextRetryAt) rather than sleeping inline.
 *
 * Issue #494: rows are claimed with a DB lease (`lockedBy`/`lockedUntil`) so concurrent
 * replicas cannot double-deliver the same attempt. The subscription secret is resolved
 * from the subscription record at delivery time and never read from the delivery row.
 */
export async function processPendingWebhookDeliveries(
  store: WebhookStore = prisma,
  options: ProcessDeliveriesOptions = {},
): Promise<{ processed: number; succeeded: number; retried: number; deadLettered: number }> {
  if (!store?.webhookDelivery?.findMany || !store?.webhookDelivery?.update) {
    return { processed: 0, succeeded: 0, retried: 0, deadLettered: 0 };
  }

  const now = new Date();
  const maxAttempts = options.maxAttempts ?? 5;
  const initialDelay = options.initialDelayMs ?? 1000;
  const backoffFactor = options.backoffFactor ?? 2;
  const workerId = options.workerId ?? `worker-${process.pid}-${generateDeliveryId()}`;
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_WORKER_CONCURRENCY);

  let pending: any[] = [];
  try {
    pending = await store.webhookDelivery.findMany({
      where: {
        status: "PENDING_RETRY",
        nextRetryAt: { lte: now },
        OR: [
          { lockedUntil: null },
          { lockedUntil: { lt: now } },
        ],
      },
      take: 20,
      orderBy: { nextRetryAt: "asc" },
    });
  } catch (err) {
    console.error("[webhooks] error finding pending deliveries:", redactSecret(err));
    return { processed: 0, succeeded: 0, retried: 0, deadLettered: 0 };
  }

  if (pending.length === 0) {
    return { processed: 0, succeeded: 0, retried: 0, deadLettered: 0 };
  }

  let succeeded = 0;
  let retried = 0;
  let deadLettered = 0;
  let processed = 0;

  // Claim rows with a lease before delivering. If updateMany is available, use an
  // atomic conditional claim so only one replica wins each row.
  const claimed: any[] = [];
  for (const delivery of pending) {
    const leaseUntil = new Date(Date.now() + leaseMs);
    if (store.webhookDelivery.updateMany) {
      try {
        const res = await store.webhookDelivery.updateMany({
          where: {
            id: delivery.id,
            status: "PENDING_RETRY",
            OR: [
              { lockedUntil: null },
              { lockedUntil: { lt: new Date() } },
            ],
          },
          data: {
            lockedBy: workerId,
            lockedUntil: leaseUntil,
          },
        });
        if (res && res.count > 0) {
          claimed.push({ ...delivery, lockedBy: workerId, lockedUntil: leaseUntil });
        }
      } catch (err) {
        console.error("[webhooks] failed to claim delivery lease:", redactSecret(err));
      }
    } else {
      // Fallback for stores without updateMany (e.g. simple test doubles).
      try {
        await store.webhookDelivery.update({
          where: { id: delivery.id },
          data: { lockedBy: workerId, lockedUntil: leaseUntil },
        });
        claimed.push({ ...delivery, lockedBy: workerId, lockedUntil: leaseUntil });
      } catch (err) {
        console.error("[webhooks] failed to claim delivery lease:", redactSecret(err));
      }
    }
  }

  const processOne = async (delivery: any): Promise<void> => {
    processed++;
    const secret = await resolveSubscriptionSecret(store, delivery.subscriptionId);
    if (!secret) {
      // Cannot sign without a secret; dead-letter to avoid infinite retries.
      const attempts = (delivery.attempts ?? 0) + 1;
      try {
        await store.webhookDelivery!.update({
          where: { id: delivery.id },
          data: {
            status: "DEAD_LETTER",
            attempts,
            lastError: "Subscription secret unavailable",
            lockedBy: null,
            lockedUntil: null,
          },
        });
      } catch (err) {
        console.error("[webhooks] failed to dead-letter delivery:", redactSecret(err));
      }
      deadLettered++;
      return;
    }

    const deliveryId = delivery.deliveryId ?? delivery.id;
    const timestamp = String(Math.floor(Date.now() / 1000));

    const result = await deliverWebhookWithRetry(
      delivery.url,
      delivery.payload,
      secret,
      delivery.event,
      {
        maxRetries: 1,
        fetchFn: options.fetchFn,
        fetchTimeoutMs: options.fetchTimeoutMs,
        jobTimeoutMs: options.jobTimeoutMs,
        maxResponseBytes: options.maxResponseBytes,
        deliveryId,
        timestamp,
      },
    );

    const attempts = (delivery.attempts ?? 0) + 1;

    if (result.success) {
      await store.webhookDelivery!.update({
        where: { id: delivery.id },
        data: {
          status: "SUCCESS",
          attempts,
          responseCode: result.statusCode ?? 200,
          lastError: null,
          lockedBy: null,
          lockedUntil: null,
        },
      });
      succeeded++;
    } else {
      if (attempts >= (delivery.maxAttempts ?? maxAttempts)) {
        await store.webhookDelivery!.update({
          where: { id: delivery.id },
          data: {
            status: "DEAD_LETTER",
            attempts,
            responseCode: result.statusCode ?? null,
            lastError: result.error ?? "Max retry attempts exceeded",
            lockedBy: null,
            lockedUntil: null,
          },
        });
        deadLettered++;
      } else {
        const nextDelay = initialDelay * Math.pow(backoffFactor, attempts);
        await store.webhookDelivery!.update({
          where: { id: delivery.id },
          data: {
            status: "PENDING_RETRY",
            attempts,
            nextRetryAt: new Date(Date.now() + nextDelay),
            responseCode: result.statusCode ?? null,
            lastError: result.error ?? null,
            lockedBy: null,
            lockedUntil: null,
          },
        });
        retried++;
      }
    }
  };

  // Bounded concurrency processing.
  let index = 0;
  const runners: Promise<void>[] = [];
  const workerCount = Math.min(concurrency, claimed.length);
  for (let i = 0; i < workerCount; i++) {
    runners.push(
      (async () => {
        // eslint-disable-next-line no-constant-condition
        while (true) {
          const current = index++;
          if (current >= claimed.length) break;
          try {
            await processOne(claimed[current]);
          } catch (err) {
            console.error("[webhooks] delivery processing error:", redactSecret(err));
          }
        }
      })(),
    );
  }
  await Promise.all(runners);

  return {
    processed,
    succeeded,
    retried,
    deadLettered,
  };
}

export interface WebhookWorkerHandle {
  stop: () => void;
  processOnce: () => Promise<{ processed: number; succeeded: number; retried: number; deadLettered: number }>;
}

/**
 * Runs a background worker retrying pending webhook deliveries periodically (issue #379).
 * Issue #493: bounded concurrency and timeouts are enforced per delivery.
 */
export function startWebhookRetryWorker(
  options: {
    store?: WebhookStore;
    intervalMs?: number;
    fetchFn?: typeof fetch;
    maxAttempts?: number;
    initialDelayMs?: number;
    backoffFactor?: number;
    fetchTimeoutMs?: number;
    jobTimeoutMs?: number;
    maxResponseBytes?: number;
    concurrency?: number;
    leaseMs?: number;
    workerId?: string;
  } = {},
): WebhookWorkerHandle {
  const store = options.store ?? prisma;
  const intervalMs = options.intervalMs ?? 5000;
  let running = false;
  let timer: NodeJS.Timeout | null = null;

  const run = async () => {
    if (running) return;
    running = true;
    try {
      await processPendingWebhookDeliveries(store, options);
    } catch (err) {
      console.error("[webhooks-worker] unhandled cycle error:", redactSecret(err));
    } finally {
      running = false;
    }
  };

  timer = setInterval(() => {
    void run();
  }, intervalMs);
  if (timer.unref) timer.unref();

  return {
    stop: () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
    processOnce: () => processPendingWebhookDeliveries(store, options),
  };
}
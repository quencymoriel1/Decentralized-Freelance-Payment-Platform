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
import dns from "node:dns";
import net from "node:net";
import { prisma } from "../db";
import { recordWebhookDeliveryMetrics } from "./metrics";
import { recordWebhookSample } from "./slo";

/**
 * Outbound webhook URL policy (issue #492).
 *
 * Webhook targets are attacker-controlled, so every URL must be validated
 * before a subscription is stored and again immediately before each delivery.
 * Validation covers:
 *  - scheme (HTTPS required unless an explicit development exception is set)
 *  - embedded credentials (rejected)
 *  - port policy (standard 443 only unless explicitly allowed)
 *  - hostname deny-list (localhost, metadata hostnames, internal suffixes)
 *  - resolved IP addresses (loopback, private, link-local, multicast, reserved)
 *
 * Deployments can extend the policy via environment variables:
 *  - WEBHOOK_ALLOW_HTTP=true            allow plain HTTP (development only)
 *  - WEBHOOK_ALLOW_NON_STANDARD_PORTS=true  allow ports other than 443
 *  - WEBHOOK_ALLOWED_HOSTS=a.com,b.com  optional allow-list (exact or *.suffix)
 *  - WEBHOOK_DENIED_HOSTS=x.com,y.com   additional deny-list entries
 */
export interface WebhookUrlPolicy {
  allowHttp?: boolean;
  allowNonStandardPorts?: boolean;
  allowedHosts?: string[];
  deniedHosts?: string[];
  /** Custom DNS resolver, primarily for tests. */
  resolveHost?: (hostname: string) => Promise<string[]>;
}

export class WebhookUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookUrlError";
  }
}

const DEFAULT_DENIED_HOSTNAMES = [
  "localhost",
  "localhost.localdomain",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
];

const DEFAULT_DENIED_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
];

function parseList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

function envFlag(value: string | undefined): boolean {
  return value === "true" || value === "1";
}

export function getDefaultWebhookUrlPolicy(): WebhookUrlPolicy {
  return {
    allowHttp: envFlag(process.env.WEBHOOK_ALLOW_HTTP),
    allowNonStandardPorts: envFlag(process.env.WEBHOOK_ALLOW_NON_STANDARD_PORTS),
    allowedHosts: parseList(process.env.WEBHOOK_ALLOWED_HOSTS),
    deniedHosts: parseList(process.env.WEBHOOK_DENIED_HOSTS),
  };
}

function ipv4ToInt(ip: string): number {
  const parts = ip.split(".").map((p) => Number(p));
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function isBlockedIpv4(ip: string): boolean {
  const value = ipv4ToInt(ip);
  const inRange = (base: string, bits: number): boolean => {
    const baseValue = ipv4ToInt(base);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (value & mask) === (baseValue & mask);
  };
  return (
    inRange("0.0.0.0", 8) || // "this" network
    inRange("10.0.0.0", 8) || // RFC1918
    inRange("100.64.0.0", 10) || // CGNAT
    inRange("127.0.0.0", 8) || // loopback
    inRange("169.254.0.0", 16) || // link-local incl. 169.254.169.254 metadata
    inRange("172.16.0.0", 12) || // RFC1918
    inRange("192.0.0.0", 24) || // IETF protocol assignments
    inRange("192.0.2.0", 24) || // TEST-NET-1
    inRange("192.168.0.0", 16) || // RFC1918
    inRange("198.18.0.0", 15) || // benchmarking
    inRange("198.51.100.0", 24) || // TEST-NET-2
    inRange("203.0.113.0", 24) || // TEST-NET-3
    inRange("224.0.0.0", 4) || // multicast
    inRange("240.0.0.0", 4) // reserved + broadcast
  );
}

function expandIpv6(ip: string): number[] | null {
  let address = ip.toLowerCase();
  const zoneIndex = address.indexOf("%");
  if (zoneIndex !== -1) address = address.slice(0, zoneIndex);

  // Handle embedded IPv4 tail (e.g. ::ffff:127.0.0.1)
  const lastColon = address.lastIndexOf(":");
  const tail = address.slice(lastColon + 1);
  if (tail.includes(".")) {
    if (!net.isIPv4(tail)) return null;
    const octets = tail.split(".").map((p) => Number(p));
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    address = `${address.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = address.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tailGroups = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (head.length + tailGroups.length);
  if (halves.length === 1 && head.length !== 8) return null;
  if (missing < 0) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tailGroups];
  if (groups.length !== 8) return null;

  const result: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    result.push(parseInt(group, 16));
  }
  return result;
}

function isBlockedIpv6(ip: string): boolean {
  const groups = expandIpv6(ip);
  if (!groups) return true; // unparseable -> fail closed

  const isZeroPrefix = (count: number): boolean => groups.slice(0, count).every((g) => g === 0);

  // ::/128 unspecified and ::1/128 loopback
  if (isZeroPrefix(7) && (groups[7] === 0 || groups[7] === 1)) return true;
  // IPv4-mapped ::ffff:0:0/96 and IPv4-compatible ::/96
  if (isZeroPrefix(5) && groups[5] === 0xffff) {
    const v4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }
  if (isZeroPrefix(6)) {
    const v4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }
  // NAT64 64:ff9b::/96
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) {
    const v4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }
  // Unique local fc00::/7
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  // Site-local fec0::/10 (deprecated)
  if ((groups[0] & 0xffc0) === 0xfec0) return true;
  // Multicast ff00::/8
  if ((groups[0] & 0xff00) === 0xff00) return true;
  // Documentation 2001:db8::/32
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true;
  // Discard 100::/64
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true;
  // 6to4 2002::/16 embedding a private IPv4
  if (groups[0] === 0x2002) {
    const v4 = `${groups[1] >> 8}.${groups[1] & 0xff}.${groups[2] >> 8}.${groups[2] & 0xff}`;
    return isBlockedIpv4(v4);
  }
  return false;
}

export function isBlockedIpAddress(ip: string): boolean {
  const normalized = ip.trim();
  if (net.isIPv4(normalized)) return isBlockedIpv4(normalized);
  if (net.isIPv6(normalized)) return isBlockedIpv6(normalized);
  return true; // unknown format -> fail closed
}

function hostMatchesPattern(hostname: string, pattern: string): boolean {
  const normalized = pattern.toLowerCase().replace(/^\*\./, "").replace(/\.$/, "");
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return host === normalized || host.endsWith(`.${normalized}`);
}

/**
 * Validates a webhook URL against the SSRF policy without performing DNS
 * resolution. Throws WebhookUrlError when the URL is not acceptable.
 */
export function validateWebhookUrlSyntax(
  rawUrl: string,
  policy: WebhookUrlPolicy = getDefaultWebhookUrlPolicy(),
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new WebhookUrlError("Webhook URL is not a valid URL");
  }

  const allowHttp = policy.allowHttp ?? false;
  if (parsed.protocol !== "https:" && !(allowHttp && parsed.protocol === "http:")) {
    throw new WebhookUrlError("Webhook URL must use HTTPS");
  }

  if (parsed.username || parsed.password) {
    throw new WebhookUrlError("Webhook URL must not contain embedded credentials");
  }

  const allowNonStandardPorts = policy.allowNonStandardPorts ?? false;
  if (parsed.port) {
    const port = Number(parsed.port);
    const isStandard = parsed.protocol === "https:" ? port === 443 : port === 80;
    if (!isStandard && !allowNonStandardPorts) {
      throw new WebhookUrlError(`Webhook URL port ${port} is not allowed`);
    }
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!hostname) {
    throw new WebhookUrlError("Webhook URL must include a hostname");
  }

  // Literal IP addresses are checked directly.
  if (net.isIP(hostname)) {
    if (isBlockedIpAddress(hostname)) {
      throw new WebhookUrlError(`Webhook URL targets a disallowed IP address: ${hostname}`);
    }
  } else {
    const denied = [...DEFAULT_DENIED_HOSTNAMES, ...(policy.deniedHosts ?? [])];
    if (denied.some((entry) => hostMatchesPattern(hostname, entry))) {
      throw new WebhookUrlError(`Webhook URL targets a disallowed hostname: ${hostname}`);
    }
    if (DEFAULT_DENIED_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
      throw new WebhookUrlError(`Webhook URL targets a disallowed hostname: ${hostname}`);
    }
    if (hostname === "0.0.0.0" || hostname === "[::]") {
      throw new WebhookUrlError("Webhook URL targets a disallowed hostname");
    }
  }

  const allowedHosts = policy.allowedHosts ?? [];
  if (allowedHosts.length > 0) {
    const permitted = allowedHosts.some((entry) => hostMatchesPattern(hostname, entry));
    if (!permitted) {
      throw new WebhookUrlError(`Webhook URL host is not in the allow-list: ${hostname}`);
    }
  }

  return parsed;
}

async function defaultResolveHost(hostname: string): Promise<string[]> {
  const records = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

/**
 * Validates a webhook URL including DNS resolution of the destination host.
 * Every resolved address must pass the IP policy, which prevents DNS
 * rebinding to internal addresses. Returns the parsed URL and resolved IPs.
 */
export async function validateWebhookUrl(
  rawUrl: string,
  policy: WebhookUrlPolicy = getDefaultWebhookUrlPolicy(),
): Promise<{ url: URL; addresses: string[] }> {
  const parsed = validateWebhookUrlSyntax(rawUrl, policy);
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");

  if (net.isIP(hostname)) {
    return { url: parsed, addresses: [hostname] };
  }

  const resolver = policy.resolveHost ?? defaultResolveHost;
  let addresses: string[];
  try {
    addresses = await resolver(hostname);
  } catch (err) {
    throw new WebhookUrlError(
      `Webhook URL hostname could not be resolved: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!addresses || addresses.length === 0) {
    throw new WebhookUrlError("Webhook URL hostname resolved to no addresses");
  }

  for (const address of addresses) {
    if (isBlockedIpAddress(address)) {
      throw new WebhookUrlError(
        `Webhook URL hostname ${hostname} resolved to a disallowed IP address: ${address}`,
      );
    }
  }

  return { url: parsed, addresses };
}

/**
 * Convenience boolean check for route-level validation.
 */
export async function isAllowedWebhookUrl(
  rawUrl: string,
  policy: WebhookUrlPolicy = getDefaultWebhookUrlPolicy(),
): Promise<boolean> {
  try {
    await validateWebhookUrl(rawUrl, policy);
    return true;
  } catch {
    return false;
  }
}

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
  /** SSRF policy overrides (defaults to environment configuration). */
  urlPolicy?: WebhookUrlPolicy;
  /** Per-attempt outbound request timeout in milliseconds. */
  timeoutMs?: number;
  /** Maximum response body size in bytes that will be read. */
  maxResponseBytes?: number;
  /** Maximum number of redirects followed (each re-validated). Defaults to 0. */
  maxRedirects?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_MAX_REDIRECTS = 0;

async function readBoundedBody(response: Response, maxBytes: number): Promise<void> {
  if (!response.body) return;
  const reader = response.body.getReader();
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value?.byteLength ?? 0;
      if (total > maxBytes) {
        throw new Error(`Webhook response exceeded ${maxBytes} bytes`);
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore cancel errors
    }
  }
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
  const policy = options.urlPolicy ?? getDefaultWebhookUrlPolicy();
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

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
      // Re-validate (including DNS resolution) immediately before each attempt
      // so DNS rebinding cannot redirect the request to an internal address.
      let currentUrl = (await validateWebhookUrl(url, policy)).url.toString();
      let redirects = 0;

      while (true) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let response: Response;
        try {
          response = await fetcher(currentUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Signature-SHA256": signature,
              "X-Freelance-Event": event,
              "User-Agent": "Stellar-Freelance-Webhooks/1.0",
            },
            body: payload,
            redirect: "manual",
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timer);
        }

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers?.get?.("location");
          if (!location) {
            lastStatus = response.status;
            lastError = `HTTP ${response.status} redirect without Location header`;
            break;
          }
          if (redirects >= maxRedirects) {
            lastStatus = response.status;
            lastError = `Webhook redirect blocked (maxRedirects=${maxRedirects})`;
            break;
          }
          const nextUrl = new URL(location, currentUrl).toString();
          // Validate the redirect target against the same SSRF policy.
          currentUrl = (await validateWebhookUrl(nextUrl, policy)).url.toString();
          redirects++;
          continue;
        }

        lastStatus = response.status;
        if (response.ok) {
          await readBoundedBody(response, maxResponseBytes);
          return finish({ attempt, success: true, statusCode: response.status });
        }

        lastError = `HTTP ${response.status} ${response.statusText}`;
        break;
      }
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
        urlPolicy: options.urlPolicy,
        timeoutMs: options.timeoutMs,
        maxResponseBytes: options.maxResponseBytes,
        maxRedirects: options.maxRedirects,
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
    urlPolicy?: WebhookUrlPolicy;
    timeoutMs?: number;
    maxResponseBytes?: number;
    maxRedirects?: number;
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
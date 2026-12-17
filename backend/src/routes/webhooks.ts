/**
 * webhooks.ts
 *
 * REST API for managing external webhook subscriptions (issue #313).
 *
 * All endpoints require authentication and are scoped to the owning user.
 *
 * POST   /api/webhooks                — register a destination URL with HMAC secret
 * GET    /api/webhooks                — list the caller's webhook subscriptions
 * GET    /api/webhooks/:id            — get a single webhook subscription
 * PATCH  /api/webhooks/:id            — update URL / events / enabled state
 * POST   /api/webhooks/:id/rotate-secret — rotate the HMAC secret
 * DELETE /api/webhooks/:id            — remove a webhook subscription
 */

import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db";
import { validate } from "../middleware/validate";
import { AppError } from "../middleware/errorHandler";
import { requireAuth } from "../middleware/auth";

export const webhooksRouter = Router();

/** Maximum number of webhook subscriptions a single user may own. */
export const MAX_WEBHOOKS_PER_USER = 10;

/** Maximum number of event filters allowed on a single subscription. */
export const MAX_EVENT_FILTERS_PER_WEBHOOK = 50;

/** Allow plain HTTP only when explicitly enabled for local development. */
const ALLOW_INSECURE_WEBHOOK_HTTP =
  process.env.WEBHOOK_ALLOW_INSECURE_HTTP === "true" &&
  process.env.NODE_ENV !== "production";

/** Optional comma-separated host allowlist (e.g. "hooks.example.com,api.partner.io"). */
const WEBHOOK_HOST_ALLOWLIST = (process.env.WEBHOOK_HOST_ALLOWLIST ?? "")
  .split(",")
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);

/** Optional comma-separated host denylist. */
const WEBHOOK_HOST_DENYLIST = (process.env.WEBHOOK_HOST_DENYLIST ?? "")
  .split(",")
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata",
  "metadata.google.internal",
  "instance-data",
]);

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && parts[2] === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && parts[2] === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved + broadcast
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  return false;
}

function isPrivateOrReservedIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized === "::" || normalized === "::1") return true;
  if (normalized.startsWith("fe80:")) return true; // link-local
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true; // unique local
  if (normalized.startsWith("ff")) return true; // multicast
  // IPv4-mapped IPv6 (::ffff:127.0.0.1)
  const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateOrReservedIpv4(mapped[1]);
  return false;
}

function isPrivateOrReservedIp(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return isPrivateOrReservedIpv4(ip);
  if (family === 6) return isPrivateOrReservedIpv6(ip);
  return true;
}

/**
 * Validate a webhook destination URL against the SSRF / HTTPS policy.
 * Throws an AppError(400) when the URL is not acceptable.
 */
export async function assertSafeWebhookUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AppError(400, "A valid webhook destination URL is required");
  }

  if (parsed.protocol !== "https:" && !(ALLOW_INSECURE_WEBHOOK_HTTP && parsed.protocol === "http:")) {
    throw new AppError(400, "Webhook destination URL must use HTTPS");
  }

  if (parsed.username || parsed.password) {
    throw new AppError(400, "Webhook destination URL must not contain credentials");
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!hostname) {
    throw new AppError(400, "Webhook destination URL must include a hostname");
  }

  if (BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith(".localhost") || hostname.endsWith(".internal")) {
    throw new AppError(400, "Webhook destination host is not allowed");
  }

  if (WEBHOOK_HOST_DENYLIST.includes(hostname)) {
    throw new AppError(400, "Webhook destination host is not allowed");
  }

  if (WEBHOOK_HOST_ALLOWLIST.length > 0 && !WEBHOOK_HOST_ALLOWLIST.includes(hostname)) {
    throw new AppError(400, "Webhook destination host is not on the allowlist");
  }

  // Reject literal IP addresses that are private/reserved.
  if (net.isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new AppError(400, "Webhook destination IP address is not allowed");
    }
    return parsed;
  }

  // Resolve DNS and reject if any resolved address is private/reserved.
  let addresses: { address: string; family: number }[];
  try {
    addresses = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new AppError(400, "Webhook destination hostname could not be resolved");
  }

  if (addresses.length === 0) {
    throw new AppError(400, "Webhook destination hostname could not be resolved");
  }

  for (const { address } of addresses) {
    if (isPrivateOrReservedIp(address)) {
      throw new AppError(400, "Webhook destination resolves to a disallowed IP address");
    }
  }

  return parsed;
}

const webhookUrlSchema = z
  .string()
  .url("A valid HTTPS destination URL is required")
  .superRefine(async (value, ctx) => {
    try {
      await assertSafeWebhookUrl(value);
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: err instanceof AppError ? err.message : "Webhook destination URL is not allowed",
      });
    }
  });

export const createWebhookSchema = z.object({
  url: webhookUrlSchema,
  secret: z.string().min(8, "HMAC secret must be at least 8 characters").optional(),
  events: z
    .array(z.string().min(1))
    .min(1)
    .max(MAX_EVENT_FILTERS_PER_WEBHOOK, `At most ${MAX_EVENT_FILTERS_PER_WEBHOOK} event filters are allowed`)
    .default(["*"]),
});

export const updateWebhookSchema = z
  .object({
    url: webhookUrlSchema.optional(),
    events: z
      .array(z.string().min(1))
      .min(1)
      .max(MAX_EVENT_FILTERS_PER_WEBHOOK, `At most ${MAX_EVENT_FILTERS_PER_WEBHOOK} event filters are allowed`)
      .optional(),
    isActive: z.boolean().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: "At least one field must be provided",
  });

function stripSecret<T extends { secret?: string }>(subscription: T): Omit<T, "secret"> {
  const { secret: _secret, ...rest } = subscription;
  return rest;
}

async function getAuthenticatedUserId(res: { locals: Record<string, any> }): Promise<string> {
  const userId: string | undefined = res.locals.userId ?? res.locals.user?.id;
  if (userId) return userId;

  const stellarAddress: string | undefined = res.locals.stellarAddress;
  if (!stellarAddress) {
    throw new AppError(401, "Authentication required");
  }

  const user = await prisma.user.findUnique({
    where: { stellarAddress },
    select: { id: true },
  });
  if (!user) {
    throw new AppError(401, "Authentication required");
  }
  return user.id;
}

async function findOwnedSubscription(id: string, userId: string) {
  const subscription = await prisma.webhookSubscription.findUnique({
    where: { id },
  });
  if (!subscription) {
    throw new AppError(404, "Webhook subscription not found");
  }
  if (subscription.userId !== userId) {
    // Do not leak existence of other users' subscriptions.
    throw new AppError(404, "Webhook subscription not found");
  }
  return subscription;
}

// POST /api/webhooks
webhooksRouter.post(
  "/",
  requireAuth,
  validate(createWebhookSchema),
  async (req, res, next) => {
    try {
      const userId = await getAuthenticatedUserId(res);
      const { url, events } = req.body;
      const secret = req.body.secret ?? crypto.randomBytes(32).toString("hex");

      const existingCount = await prisma.webhookSubscription.count({
        where: { userId },
      });
      if (existingCount >= MAX_WEBHOOKS_PER_USER) {
        throw new AppError(
          429,
          `Webhook subscription limit reached (max ${MAX_WEBHOOKS_PER_USER} per user)`,
        );
      }

      const subscription = await prisma.webhookSubscription.create({
        data: {
          url,
          secret,
          events,
          userId,
        },
      });

      // Secret is returned only to the owner at creation time.
      res.status(201).json(subscription);
    } catch (err) {
      next(err);
    }
  },
);

// GET /api/webhooks
webhooksRouter.get("/", requireAuth, async (_req, res, next) => {
  try {
    const userId = await getAuthenticatedUserId(res);
    const subscriptions = await prisma.webhookSubscription.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
    });
    res.json(subscriptions.map(stripSecret));
  } catch (err) {
    next(err);
  }
});

// GET /api/webhooks/:id
webhooksRouter.get("/:id", requireAuth, async (req, res, next) => {
  try {
    const userId = await getAuthenticatedUserId(res);
    const subscription = await findOwnedSubscription(req.params.id, userId);
    res.json(stripSecret(subscription));
  } catch (err) {
    next(err);
  }
});

// PATCH /api/webhooks/:id
webhooksRouter.patch(
  "/:id",
  requireAuth,
  validate(updateWebhookSchema),
  async (req, res, next) => {
    try {
      const userId = await getAuthenticatedUserId(res);
      await findOwnedSubscription(req.params.id, userId);

      const { url, events, isActive } = req.body;
      const data: Record<string, unknown> = {};
      if (url !== undefined) data.url = url;
      if (events !== undefined) data.events = events;
      if (isActive !== undefined) data.isActive = isActive;

      const updated = await prisma.webhookSubscription.update({
        where: { id: req.params.id },
        data,
      });

      res.json(stripSecret(updated));
    } catch (err) {
      next(err);
    }
  },
);

// POST /api/webhooks/:id/rotate-secret
webhooksRouter.post("/:id/rotate-secret", requireAuth, async (req, res, next) => {
  try {
    const userId = await getAuthenticatedUserId(res);
    await findOwnedSubscription(req.params.id, userId);

    const newSecret = crypto.randomBytes(32).toString("hex");
    const rotatedAt = new Date();

    const updated = await prisma.webhookSubscription.update({
      where: { id: req.params.id },
      data: {
        secret: newSecret,
        rotatedAt,
      },
    });

    // Secret is returned only to the owner at rotation time.
    res.json({
      id: updated.id,
      secret: updated.secret,
      rotatedAt: updated.rotatedAt,
      updatedAt: updated.updatedAt,
    });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/webhooks/:id
webhooksRouter.delete("/:id", requireAuth, async (req, res, next) => {
  try {
    const userId = await getAuthenticatedUserId(res);
    await findOwnedSubscription(req.params.id, userId);

    await prisma.webhookSubscription.delete({
      where: { id: req.params.id },
    });

    res.json({ deleted: true, id: req.params.id });
  } catch (err) {
    next(err);
  }
});

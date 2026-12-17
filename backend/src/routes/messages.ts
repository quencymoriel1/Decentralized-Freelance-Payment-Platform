/**
 * messages.ts
 *
 * The job-scoped conversation between a job's client and its freelancer.
 *
 * Routes:
 *   GET  /api/messages/unread         — unread counts per job, plus a total
 *   GET  /api/messages/:jobId         — the latest messages, oldest first
 *   POST /api/messages/:jobId         — send a message
 *   POST /api/messages/:jobId/read    — mark the other party's messages read
 *
 * Privacy: a message is readable only by the two participants of its job. Every
 * route resolves the caller against `job.client` / `job.freelancer` before it
 * touches a `Message` row, so a third party gets a 403 even by guessing a job
 * id. Nothing here trusts a client-supplied sender either: the sender id is
 * taken from the job row that the caller just matched against.
 */

import { Router } from "express";
import { z } from "zod";
import { config } from "../config";
import { prisma } from "../db";
import { requireAuth, verifyAuthToken } from "../middleware/auth";
import { validate } from "../middleware/validate";
import { AppError } from "../middleware/errorHandler";
import { validateAndSanitizeMessageBody } from "../lib/sanitizer";
import { messageEmitter, publishMessageEvent } from "../lib/messageBus";
import { consumeStreamTicket, issueStreamTicket } from "../lib/streamTickets";

export const messagesRouter = Router();
export { messageEmitter };

const activeStreams = {
  total: 0,
  byAddress: new Map<string, number>(),
};

export function resetActiveStreamsForTests(): void {
  activeStreams.total = 0;
  activeStreams.byAddress.clear();
}

/** A message body is a chat line, not a document. */
export const sendMessageSchema = z.object({
  body: z.string().trim().min(1, "A message cannot be empty").max(2000),
});

const getMessagesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  before: z.string().min(1).optional(),
});

/** The job plus whichever of its two participants the caller is. */
interface ParticipantJob {
  id: string;
  clientId: string;
  freelancerId: string | null;
  isClient: boolean;
}

/**
 * Load a job and assert the caller is one of its participants.
 *
 * Throws 404 for a missing job and 403 otherwise — the same pair for "no such
 * job" and "not your job", so the response cannot be used to probe which job
 * ids exist with only the id.
 */
async function loadParticipantJob(jobId: string, address: string): Promise<ParticipantJob> {
  const job = await prisma.job.findUnique({
    where: { id: jobId },
    include: { client: true, freelancer: true },
  });
  if (!job) throw new AppError(404, "Job not found");

  const isClient = job.client.stellarAddress === address;
  const isFreelancer = job.freelancer?.stellarAddress === address;
  if (!isClient && !isFreelancer) {
    throw new AppError(403, "Only this job's client and freelancer can see its messages");
  }

  return { id: job.id, clientId: job.clientId, freelancerId: job.freelancerId, isClient };
}

/**
 * The messages that are unread *for* `address`: sent by the other party, in a
 * job the address participates in, and not yet read.
 */
function unreadFor(address: string) {
  return {
    readAt: null,
    sender: { stellarAddress: { not: address } },
    job: {
      OR: [
        { client: { stellarAddress: address } },
        { freelancer: { stellarAddress: address } },
      ],
    },
  };
}

// GET /api/messages/unread
//
// Registered before `/:jobId` so "unread" is not read as a job id.
messagesRouter.get("/unread", requireAuth, async (_req, res, next) => {
  try {
    const address = res.locals.stellarAddress;

    // Grouped in the database rather than counted in JS: the response is one
    // entry per job, so an account with a long unread history does not have to
    // ship every row to be counted.
    const rows = await prisma.message.groupBy({
      by: ["jobId"],
      where: unreadFor(address),
      _count: { _all: true },
    });

    const byJob = rows.map((row) => ({ jobId: row.jobId, count: row._count._all }));
    res.json({
      total: byJob.reduce((sum, entry) => sum + entry.count, 0),
      byJob,
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/messages/:jobId/stream-ticket (issue #510)
//
// Native EventSource cannot attach an Authorization header, so the client
// exchanges its short-lived bearer session for an opaque single-use ticket.
// The long-lived JWT never appears in a URL.
messagesRouter.post("/:jobId/stream-ticket", requireAuth, async (req, res, next) => {
  try {
    const address = res.locals.stellarAddress;
    await loadParticipantJob(req.params.jobId, address);

    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith("Bearer ")) {
      throw new AppError(401, "Missing authorization header");
    }
    const token = authHeader.slice(7);
    const { ticket, expiresInSeconds } = await issueStreamTicket(
      req.params.jobId,
      address,
      token,
    );
    res.status(201).json({ ticket, expiresInSeconds });
  } catch (err) {
    next(err);
  }
});

// GET /api/messages/:jobId/stream (issue #250, hardened in #510)
//
// Authentication: either an `Authorization: Bearer <jwt>` header, or a
// short-lived single-use stream ticket obtained from
// POST /api/messages/:jobId/stream-ticket (passed as `?ticket=...`).
// Long-lived bearer tokens in the query string (`?token=...`) are rejected
// outright — they would otherwise be written to request logs and archives.
messagesRouter.get("/:jobId/stream", async (req, res, next) => {
  try {
    if (req.query.token !== undefined) {
      throw new AppError(
        401,
        "Query token authentication is no longer supported; request a short-lived stream ticket first",
      );
    }

    const ticketParam = typeof req.query.ticket === "string" ? req.query.ticket : undefined;
    const authHeader = req.headers.authorization;
    const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : undefined;

    if (!ticketParam && !bearerToken) {
      throw new AppError(401, "Missing stream ticket");
    }

    let token = bearerToken;
    let ticketAddress: string | undefined;
    if (ticketParam) {
      const ticket = await consumeStreamTicket(ticketParam);
      if (!ticket) {
        throw new AppError(401, "Invalid or expired stream ticket");
      }
      if (ticket.jobId !== req.params.jobId) {
        throw new AppError(401, "Stream ticket is not valid for this job");
      }
      token = ticket.token;
      ticketAddress = ticket.address;
    }
    if (!token) throw new AppError(401, "Missing stream ticket");

    let address: string;
    try {
      address = await verifyAuthToken(token);
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(401, "Invalid or expired token");
    }
    if (ticketAddress && ticketAddress !== address) {
      throw new AppError(401, "Invalid or expired stream ticket");
    }

    await loadParticipantJob(req.params.jobId, address);

    if (activeStreams.total >= config.SSE_MAX_CONNECTIONS) {
      throw new AppError(429, "Too many active message streams; retry shortly");
    }
    const userConnections = activeStreams.byAddress.get(address) ?? 0;
    if (userConnections >= config.SSE_MAX_CONNECTIONS_PER_USER) {
      throw new AppError(429, "Too many active message streams for this account");
    }

    activeStreams.total += 1;
    activeStreams.byAddress.set(address, userConnections + 1);
    let closed = false;

    const heartbeat = setInterval(() => {
      if (!closed && !res.writableEnded) {
        res.write(": heartbeat\n\n");
      }
    }, config.SSE_HEARTBEAT_INTERVAL_MS);
    heartbeat.unref?.();

    let revalidating = false;
    const revalidate = setInterval(() => {
      if (closed || revalidating) return;
      revalidating = true;
      void verifyAuthToken(token)
        .then((current) => {
          if (current !== address) throw new Error("session address changed");
        })
        .catch(() => {
          cleanup();
          if (!res.writableEnded) {
            res.write("event: auth-error\ndata: {\"code\":\"SESSION_INVALID\"}\n\n");
            res.end();
          }
        })
        .finally(() => {
          revalidating = false;
        });
    }, config.SSE_AUTH_REVALIDATION_INTERVAL_MS);
    revalidate.unref?.();

    const onMessage = (msg: unknown) => {
      const m = msg as { jobId?: string };
      if (m && m.jobId === req.params.jobId && !closed && !res.writableEnded) {
        res.write(`data: ${JSON.stringify(msg)}\n\n`);
      }
    };

    function cleanup(): void {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clearInterval(revalidate);
      messageEmitter.off("message", onMessage);
      activeStreams.total = Math.max(0, activeStreams.total - 1);
      const remaining = (activeStreams.byAddress.get(address) ?? 1) - 1;
      if (remaining <= 0) activeStreams.byAddress.delete(address);
      else activeStreams.byAddress.set(address, remaining);
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    res.write("retry: 3000\n\n: connected\n\n");
    messageEmitter.on("message", onMessage);

    req.on("close", () => {
      cleanup();
      if (!res.writableEnded) res.end();
    });
    res.on("close", cleanup);
  } catch (err) {
    next(err);
  }
});

// GET /api/messages/:jobId
messagesRouter.get("/:jobId", requireAuth, async (req, res, next) => {
  try {
    const address = res.locals.stellarAddress;
    await loadParticipantJob(req.params.jobId, address);

    const query = getMessagesQuerySchema.safeParse(req.query);
    if (!query.success) throw new AppError(400, "Invalid message pagination parameters");
    const { limit, before } = query.data;

    const rows = await prisma.message.findMany({
      where: { jobId: req.params.jobId },
      ...(before ? { cursor: { id: before }, skip: 1 } : {}),
      take: limit,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      include: { sender: { select: { stellarAddress: true, displayName: true } } },
    });
    res.json(rows.reverse());
  } catch (err) {
    next(err);
  }
});

// POST /api/messages/:jobId
messagesRouter.post("/:jobId", requireAuth, validate(sendMessageSchema), async (req, res, next) => {
  try {
    const address = res.locals.stellarAddress;
    let { body } = req.body as z.infer<typeof sendMessageSchema>;
    const job = await loadParticipantJob(req.params.jobId, address);

    // Sanitize the message body to prevent script injection attacks
    body = validateAndSanitizeMessageBody(body);

    // The sender is whoever the caller just matched: never a body field.
    const senderId = job.isClient ? job.clientId : job.freelancerId;
    if (!senderId) throw new AppError(403, "Only this job's client and freelancer can post here");

    const message = await prisma.message.create({
      data: { jobId: job.id, senderId, body },
    });

    // Publish to local listeners and, when configured, other replicas (#250, #510).
    publishMessageEvent({
      ...message,
      sender: { stellarAddress: address, displayName: null },
    });

    res.status(201).json(message);
  } catch (err) {
    next(err);
  }
});

// POST /api/messages/:jobId/read
//
// Scoped to the *other* party's messages, so a user can never mark their own
// message as read-on-behalf-of the recipient.
messagesRouter.post("/:jobId/read", requireAuth, async (req, res, next) => {
  try {
    const address = res.locals.stellarAddress;
    await loadParticipantJob(req.params.jobId, address);

    const result = await prisma.message.updateMany({
      where: {
        jobId: req.params.jobId,
        readAt: null,
        sender: { stellarAddress: { not: address } },
      },
      data: { readAt: new Date() },
    });
    res.json({ markedRead: result.count });
  } catch (err) {
    next(err);
  }
});

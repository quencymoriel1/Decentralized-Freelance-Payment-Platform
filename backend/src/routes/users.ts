/**
 * users.ts
 *
 * POST /api/users/auth            — issue JWT after verifying a signed Stellar challenge
 * POST /api/users/logout          — revoke current session (auth required)
 * GET  /api/users/:addr           — get public profile
 * GET  /api/users/:addr/transactions — on-chain history for the user's escrows
 * GET  /api/users/:addr/reminders — milestones that are due soon or overdue
 * PUT  /api/users/me              — update display name / bio (auth required)
 *
 * Auth flow (challenge-response):
 *   1. Client calls GET /api/users/challenge?address=G...
 *   2. Server returns a random nonce.
 *   3. Client signs nonce with Freighter (Stellar keypair).
 *   4. Client posts { address, signature, nonce } to /api/users/auth.
 *   5. Server verifies signature with stellar-sdk, issues JWT.
 *
 * Nonces are stored in the database (single-use, 60s TTL) so they survive
 * restarts and work across instances.
 *
 * Sessions are tracked in UserSession for token revocation (issue #172). Logout
 * increments the token version, invalidating all tokens with a lower version.
 */

import { Router, type Request, type Response, type NextFunction } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { SignJWT } from "jose";
import { prisma } from "../db";
import { config } from "../config";
import { requireAuth } from "../middleware/auth";
import { validate } from "../middleware/validate";
import { idempotency } from "../middleware/idempotency";
import { AppError } from "../middleware/errorHandler";
import { consumeNonce, issueNonce, type AuthNonceStore } from "../lib/authNonce";
import { verifySignedMessage } from "../lib/signature";
import { isValidStellarAddress } from "../lib/stellarAddress";
import { formatBaseUnitsForAsset } from "../lib/assets";
import { buildMilestoneReminders, parseHorizonHours } from "../lib/reminders";
import { transactionHistoryQuerySchema } from "../lib/schemas";
import { sanitizeText } from "../lib/sanitize";
import {
  FREELANCER_DIRECTORY_TTL_MS,
  freelancerDirectoryCache,
  invalidateFreelancerDirectory,
  sendCachedJson,
} from "../lib/cache";
import {
  generateVerificationToken,
  sendVerificationEmail,
  isEmailVerified,
  EMAIL_VERIFICATION_TOKEN_TTL_MS,
} from "../lib/emailVerification";

export const usersRouter = Router();

const secret = new TextEncoder().encode(config.JWT_SECRET);

// `prisma.authNonce` structurally satisfies the store interface.
const nonceStore = prisma.authNonce as unknown as AuthNonceStore;

export const challengeSchema = z.object({ address: z.string().refine(isValidStellarAddress) });

async function sendChallenge(req: Request, res: Response, next: NextFunction) {
  try {
    const address = req.method === "POST" ? req.body.address : String(req.query.address ?? "");
    if (!isValidStellarAddress(address)) throw new AppError(400, "Invalid Stellar address");

    const nonce = await issueNonce(nonceStore, address);
    res.set("Cache-Control", "no-store").json({ nonce });
  } catch (err) {
    next(err);
  }
}

usersRouter.get("/challenge", sendChallenge);
usersRouter.post("/challenge", validate(challengeSchema), sendChallenge);

// POST /api/users/auth
export const authSchema = z.object({
  address: z.string().refine(isValidStellarAddress, "Invalid Stellar address"),
  /** Base64-encoded signature of the nonce */
  signature: z.string(),
  nonce: z.string(),
});

// POST /api/users/auth (idempotent, issue #267)
usersRouter.post("/auth", idempotency(), validate(authSchema), async (req, res, next) => {
  try {
    const { address, signature, nonce } = req.body as z.infer<typeof authSchema>;

    // Single use: consuming deletes the stored nonce on a match.
    const consumed = await consumeNonce(nonceStore, address, nonce);
    if (!consumed) throw new AppError(401, "Invalid or expired nonce");

    // Verify the SEP-53 signature the wallet produced over the nonce.
    if (!verifySignedMessage(address, nonce, signature)) {
      throw new AppError(401, "Signature verification failed");
    }

    // Upsert user
    const user = await prisma.user.upsert({
      where: { stellarAddress: address },
      create: { stellarAddress: address },
      update: {},
    });
    // A first login adds a row the public directory lists.
    invalidateFreelancerDirectory();

    // Create a new session for token revocation tracking (issue #172, #486).
    // The token version is monotonically increasing per user: it is derived from
    // the highest version ever issued for the user (including revoked rows), so
    // a token issued after logout can never collide with a revoked token's
    // version and the session row is uniquely bound to the issued JWT.
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days
    const session = await prisma.$transaction(async (tx) => {
      const latest = await tx.userSession.findFirst({
        where: { userId: user.id },
        orderBy: { tokenVersion: "desc" },
        select: { tokenVersion: true },
      });
      const nextVersion = (latest?.tokenVersion ?? -1) + 1;
      return tx.userSession.create({
        data: {
          userId: user.id,
          tokenVersion: nextVersion,
          expiresAt,
        },
      });
    });

    const token = await new SignJWT({ sub: address, v: session.tokenVersion })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("7d")
      .sign(secret);

    res.json({ token, user });
  } catch (err) {
    next(err);
  }
});

// GET /api/users/freelancers (and GET /api/users) — public freelancer directory (#68)
interface FreelancerDirectoryPayload {
  freelancers: Array<{
    id: string;
    stellarAddress: string;
    displayName: string | null;
    bio: string | null;
    createdAt: Date;
    averageScore: number;
    totalRatings: number;
    completedJobsCount: number;
    totalJobsCount: number;
  }>;
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

/**
 * Cache key for one directory page. Every input that changes the SQL or its
 * ordering is part of the key, so a search or sort can never be served another
 * query's response.
 */
function freelancerDirectoryCacheKey(params: {
  search: string;
  sortBy: string;
  sortOrder: "asc" | "desc";
  page: number;
  limit: number;
}): string {
  return JSON.stringify([
    params.search,
    params.sortBy,
    params.sortOrder,
    params.page,
    params.limit,
  ]);
}

const FREELANCER_DIRECTORY_CACHE_CONTROL = `public, max-age=${FREELANCER_DIRECTORY_TTL_MS / 1000}`;

const getFreelancersHandler = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const sortBy = (
      typeof req.query.sortBy === "string" ? req.query.sortBy : "reputation"
    ).toLowerCase();
    const sortOrder =
      (typeof req.query.sortOrder === "string" ? req.query.sortOrder : "desc").toLowerCase() ===
      "asc"
        ? "asc"
        : "desc";
    const page = Math.max(1, parseInt(String(req.query.page ?? "1"), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? "20"), 10) || 20));

    const cacheKey = freelancerDirectoryCacheKey({ search, sortBy, sortOrder, page, limit });
    const cached = freelancerDirectoryCache.get<FreelancerDirectoryPayload>(cacheKey);
    if (cached) {
      res.set("X-Cache", "HIT");
      sendCachedJson(req, res, cached, FREELANCER_DIRECTORY_CACHE_CONTROL);
      return;
    }

    const where = search
      ? {
          OR: [
            { stellarAddress: { contains: search, mode: "insensitive" as const } },
            { displayName: { contains: search, mode: "insensitive" as const } },
            { bio: { contains: search, mode: "insensitive" as const } },
          ],
        }
      : {};

    const direction = Prisma.raw(sortOrder);
    const orderBy =
      sortBy === "jobs"
        ? Prisma.sql`"completedJobsCount" ${direction}, "totalRatings" ${direction}`
        : sortBy === "recent"
          ? Prisma.sql`"createdAt" ${direction}`
          : Prisma.sql`"averageScore" ${direction}, "totalRatings" ${direction}, "completedJobsCount" ${direction}`;
    const searchFilter = search
      ? Prisma.sql`WHERE u."stellarAddress" ILIKE ${`%${search}%`}
          OR u."displayName" ILIKE ${`%${search}%`}
          OR u."bio" ILIKE ${`%${search}%`}`
      : Prisma.empty;
    const offset = (page - 1) * limit;
    const [total, paged] = await Promise.all([
      prisma.user.count({ where }),
      prisma.$queryRaw<
        Array<{
          id: string;
          stellarAddress: string;
          displayName: string | null;
          bio: string | null;
          createdAt: Date;
          averageScore: number;
          totalRatings: number;
          completedJobsCount: number;
          totalJobsCount: number;
        }>
      >(Prisma.sql`
        WITH rating_metrics AS (
          SELECT
            r."rateeId",
            AVG(r."score")::float AS "averageScore",
            COUNT(*)::int AS "totalRatings"
          FROM "Rating" r
          GROUP BY r."rateeId"
        ),
        job_metrics AS (
          SELECT
            j."freelancerId",
            COUNT(*) FILTER (WHERE j."status"::text = 'COMPLETED')::int AS "completedJobsCount",
            COUNT(*)::int AS "totalJobsCount"
          FROM "Job" j
          WHERE j."freelancerId" IS NOT NULL
          GROUP BY j."freelancerId"
        ),
        metrics AS (
          SELECT
            u."id",
            u."stellarAddress",
            u."displayName",
            u."bio",
            u."createdAt",
            COALESCE(r."averageScore", 0::float) AS "averageScore",
            COALESCE(r."totalRatings", 0) AS "totalRatings",
            COALESCE(j."completedJobsCount", 0) AS "completedJobsCount",
            COALESCE(j."totalJobsCount", 0) AS "totalJobsCount"
          FROM "User" u
          LEFT JOIN rating_metrics r ON r."rateeId" = u."id"
          LEFT JOIN job_metrics j ON j."freelancerId" = u."id"
          ${searchFilter}
        )
        SELECT *
        FROM metrics
        ORDER BY ${orderBy}, "id" ASC
        LIMIT ${limit} OFFSET ${offset}
      `),
    ]);
    const totalPages = Math.ceil(total / limit) || 1;

    const payload: FreelancerDirectoryPayload = {
      freelancers: paged.map((user) => ({
        ...user,
        averageScore: Number(user.averageScore.toFixed(2)),
      })),
      total,
      page,
      limit,
      totalPages,
    };

    // Only successful responses are cached: a failed query must be retried on
    // the next request, not replayed for the TTL.
    freelancerDirectoryCache.set(cacheKey, payload);
    res.set("X-Cache", "MISS");
    sendCachedJson(req, res, payload, FREELANCER_DIRECTORY_CACHE_CONTROL);
  } catch (err) {
    next(err);
  }
};

usersRouter.get("/freelancers", getFreelancersHandler);
usersRouter.get("/", getFreelancersHandler);

// GET /api/users/:address/transactions
//
// The consolidated history a single action-at-a-time UI never had (issue #72).
// A user's history is the indexed events on the escrows of the jobs they took
// part in, newest ledger first. The event's `amount` is returned in whole units
// of the job's asset (like `Job.totalAmount`) rather than raw base units, and
// `txHash` is what the client turns into an explorer link.
usersRouter.get("/:address/transactions", async (req, res, next) => {
  try {
    const parsed = transactionHistoryQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw new AppError(400, parsed.error.issues.map((issue) => issue.message).join(", "));
    }
    const { page, limit } = parsed.data;
    const address = req.params.address;
    const jobs = await prisma.job.findMany({
      where: {
        OR: [
          { client: { stellarAddress: address } },
          { freelancer: { stellarAddress: address } },
        ],
      },
      select: { escrowId: true, asset: true },
    });

    const assetByEscrow = new Map<string, string>();
    for (const job of jobs) {
      if (job.escrowId !== null) assetByEscrow.set(job.escrowId.toString(), job.asset);
    }
    const escrowIds = [...assetByEscrow.keys()].map((id) => BigInt(id));
    if (escrowIds.length === 0) {
      res.json({
        data: [],
        pagination: { page, limit, total: 0, totalPages: 0 },
      });
      return;
    }

    const where = { escrowId: { in: escrowIds } };
    const [total, events] = await Promise.all([
      prisma.chainEvent.count({ where }),
      prisma.chainEvent.findMany({
        where,
        orderBy: [{ ledger: "desc" }, { id: "desc" }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    sendCachedJson(req, res, {
      data: events.map((event) => {
        const symbol = assetByEscrow.get(event.escrowId.toString()) ?? null;
        return {
          id: event.id,
          escrowId: event.escrowId.toString(),
          action: event.action,
          amount: event.amount === null ? null : formatBaseUnitsForAsset(event.amount.toString(), symbol),
          asset: symbol,
          txHash: event.txHash,
          ledger: event.ledger,
          createdAt: event.createdAt,
        };
      }),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/users/:address/reminders
//
// The in-app half of issue #74: the milestones on the address's open jobs whose
// deadline has passed or is inside the horizon (`?withinHours=`, default from
// `REMINDER_HORIZON_HOURS`). Derived on read rather than stored, so a reminder
// cannot go stale and a released milestone stops reminding immediately.
//
// Reminder email delivery is not wired yet (transactional emails use the
// verified `User.email` + opt-in preferences via lib/notifications.ts), so this
// endpoint is the only channel; `/api/users/:address/reminders` is where a
// reminder mailer would read from (see lib/reminders.ts).
usersRouter.get("/:address/reminders", async (req, res, next) => {
  try {
    const address = req.params.address;
    const withinHours = parseHorizonHours(
      req.query.withinHours,
      config.REMINDER_HORIZON_HOURS,
    );

    // Terminal states are excluded: a completed, disputed or refunded escrow has
    // no deadline left to act on.
    const jobs = await prisma.job.findMany({
      where: {
        status: { in: ["CREATED", "FUNDED", "ACTIVE"] },
        OR: [
          { client: { stellarAddress: address } },
          { freelancer: { stellarAddress: address } },
        ],
      },
      include: {
        milestones: {
          where: { status: "PENDING", deadline: { not: null } },
          orderBy: { index: "asc" },
        },
        client: { select: { stellarAddress: true } },
        freelancer: { select: { stellarAddress: true } },
      },
    });

    res.json(buildMilestoneReminders(jobs, address, new Date(), withinHours));
  } catch (err) {
    next(err);
  }
});

// GET /api/users/me — the authenticated user's own profile (#67)
//
// Registered before `/:address`, otherwise Express would match "me" as an address.
usersRouter.get("/me", requireAuth, async (_req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { stellarAddress: res.locals.stellarAddress },
    });
    if (!user) throw new AppError(404, "User not found");
    res.json(user);
  } catch (err) {
    next(err);
  }
});

// GET /api/users/me/export — GDPR / CCPA data export archive (Issue #310)
usersRouter.get("/me/export", requireAuth, async (_req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { stellarAddress: res.locals.stellarAddress },
      include: {
        jobsAsClient: {
          include: {
            milestones: true,
          },
        },
        jobsAsFreelancer: {
          include: {
            milestones: true,
          },
        },
        proposals: {
          include: {
            job: { select: { id: true, title: true } },
          },
        },
        uploadedDeliverables: true,
        ratingsGiven: true,
        ratingsReceived: true,
        savedJobs: {
          include: {
            job: { select: { id: true, title: true } },
          },
        },
        notifications: true,
        messagesSent: true,
      },
    });
    if (!user) throw new AppError(404, "User not found");

    const jobIds = [
      ...user.jobsAsClient.map((j) => j.id),
      ...user.jobsAsFreelancer.map((j) => j.id),
    ];

    const relatedMessages = await prisma.message.findMany({
      where: {
        OR: [
          { senderId: user.id },
          ...(jobIds.length > 0 ? [{ jobId: { in: jobIds } }] : []),
        ],
      },
      orderBy: { createdAt: "asc" },
      include: {
        sender: { select: { stellarAddress: true, displayName: true } },
      },
    });

    // Audit logging for data privacy request
    console.info(
      `[audit] GDPR data export executed for user ${user.stellarAddress} (${user.id}) at ${new Date().toISOString()}`,
    );

    res.json({
      exportedAt: new Date().toISOString(),
      profile: {
        id: user.id,
        stellarAddress: user.stellarAddress,
        displayName: user.displayName,
        email: user.email,
        bio: user.bio,
        notifyOnDispute: user.notifyOnDispute,
        notifyOnRelease: user.notifyOnRelease,
        notifyOnRefund: user.notifyOnRefund,
        notifyOnProposal: user.notifyOnProposal,
        notifyOnAssignment: user.notifyOnAssignment,
        createdAt: user.createdAt,
      },
      jobs: {
        asClient: user.jobsAsClient,
        asFreelancer: user.jobsAsFreelancer,
      },
      proposals: user.proposals,
      messages: relatedMessages,
      deliverables: user.uploadedDeliverables,
      ratings: {
        given: user.ratingsGiven,
        received: user.ratingsReceived,
      },
      savedJobs: user.savedJobs,
      notifications: user.notifications,
    });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/users/me — GDPR / CCPA account erasure (Issue #310)
usersRouter.delete("/me", requireAuth, async (_req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { stellarAddress: res.locals.stellarAddress },
      select: { id: true, stellarAddress: true },
    });
    if (!user) throw new AppError(404, "User not found");

    // 1. Redact personal identifiable information on User record
    await prisma.user.update({
      where: { id: user.id },
      data: {
        displayName: null,
        email: null,
        bio: null,
        notifyOnDispute: false,
        notifyOnRelease: false,
        notifyOnRefund: false,
        notifyOnProposal: false,
        notifyOnAssignment: false,
      },
    });

    // 2. Delete personal unassociated off-chain drafts and user alerts
    await prisma.savedJob.deleteMany({ where: { userId: user.id } });
    await prisma.notification.deleteMany({ where: { userId: user.id } });

    // Revoke every previously issued JWT permanently (issue #486). Session rows
    // are kept (not deleted) with their versions bumped so that any token issued
    // before erasure carries a lower version and is rejected, and a later login
    // continues from the highest version rather than reusing a revoked one.
    await prisma.userSession.updateMany({
      where: { userId: user.id },
      data: { tokenVersion: { increment: 1 }, expiresAt: new Date(0) },
    });

    // Clean up unassociated off-chain draft jobs (never funded and no assigned freelancer)
    const draftJobs = await prisma.job.findMany({
      where: {
        clientId: user.id,
        escrowId: null,
        freelancerId: null,
        status: "CREATED",
      },
      select: { id: true },
    });
    if (draftJobs.length > 0) {
      const draftIds = draftJobs.map((j) => j.id);
      await prisma.milestone.deleteMany({ where: { jobId: { in: draftIds } } });
      await prisma.proposal.deleteMany({ where: { jobId: { in: draftIds } } });
      await prisma.job.deleteMany({ where: { id: { in: draftIds } } });
    }

    // Audit logging for account erasure
    console.info(
      `[audit] GDPR account erasure executed for user ${user.stellarAddress} (${user.id}) at ${new Date().toISOString()}`,
    );

    res.json({
      message: "Account data erased and personal details redacted successfully",
      stellarAddress: user.stellarAddress,
      redacted: true,
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/users/:address
usersRouter.get("/:address", async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { stellarAddress: req.params.address },
      include: { _count: { select: { jobsAsFreelancer: true, jobsAsClient: true } } },
    });
    if (!user) throw new AppError(404, "User not found");
    res.json(user);
  } catch (err) {
    next(err);
  }
});

// PUT /api/users/me
export const updateSchema = z.object({
  // Free text is sanitised to plain text so markup cannot be stored (stored XSS).
  displayName: z.string().trim().max(80).transform(sanitizeText).optional(),
  bio: z.string().trim().max(2000).transform(sanitizeText).optional(),
  email: z
    .string()
    .email()
    .or(z.literal(""))
    .optional()
    .nullable()
    .transform((val) => (val === "" ? null : val)),
  notifyOnDispute: z.boolean().optional(),
  notifyOnRelease: z.boolean().optional(),
  notifyOnRefund: z.boolean().optional(),
  notifyOnProposal: z.boolean().optional(),
  notifyOnAssignment: z.boolean().optional(),
});

usersRouter.put("/me", requireAuth, validate(updateSchema), async (req, res, next) => {
  try {
    const stellarAddress = res.locals.stellarAddress;
    const updateData = req.body as z.infer<typeof updateSchema>;

    // If email is being changed, validate that notification preferences are compatible
    // Notifications can only be enabled if email is verified
    if (updateData.email !== undefined) {
      const hasNotificationPrefs = Object.keys(updateData).some(
        (key) =>
          key.startsWith("notifyOn") && updateData[key as keyof typeof updateData] === true,
      );

      if (hasNotificationPrefs && updateData.email) {
        // Email is being set, but notifications are being enabled without verification
        throw new AppError(
          400,
          "Email must be verified before enabling notifications. Set email first, verify it, then enable notifications.",
        );
      }

      // If email is being changed, reset verification status and notification prefs
      if (updateData.email) {
        const verificationToken = generateVerificationToken();
        const expiresAt = new Date(Date.now() + EMAIL_VERIFICATION_TOKEN_TTL_MS);

        // Create verification token
        await prisma.emailVerificationToken.create({
          data: {
            userId: (
              await prisma.user.findUnique({
                where: { stellarAddress },
                select: { id: true },
              })
            )!.id,
            email: updateData.email,
            token: verificationToken,
            expiresAt,
          },
        });

        // Send verification email
        try {
          await sendVerificationEmail(updateData.email, verificationToken, stellarAddress);
        } catch (err) {
          console.error(`Failed to send verification email to ${updateData.email}:`, err);
          throw new AppError(500, "Failed to send verification email. Please try again.");
        }

        // Update user with new email, but clear notification prefs and reset verification
        Object.assign(updateData, {
          notifyOnDispute: false,
          notifyOnRelease: false,
          notifyOnRefund: false,
          notifyOnProposal: false,
          notifyOnAssignment: false,
          emailVerifiedAt: null, // Reset verification when email changes
        });
      }
    } else {
      // If email is not being changed but notification prefs are, check verification
      const hasNotificationPrefs = Object.keys(updateData).some(
        (key) =>
          key.startsWith("notifyOn") && updateData[key as keyof typeof updateData] === true,
      );

      if (hasNotificationPrefs) {
        const user = await prisma.user.findUnique({
          where: { stellarAddress },
          select: { email: true, emailVerifiedAt: true },
        });

        if (!user || !user.email || !isEmailVerified(user.emailVerifiedAt)) {
          throw new AppError(400, "Email must be verified before enabling notifications.");
        }
      }
    }

    const user = await prisma.user.upsert({
      where: { stellarAddress },
      update: updateData,
      create: {
        stellarAddress,
        ...updateData,
      },
    });

    // Display name and bio are searchable columns in the directory.
    invalidateFreelancerDirectory();
    res.json(user);
  } catch (err) {
    next(err);
  }
});
// POST /api/users/logout — revoke current session (issue #172)
//
// Increments the token version for the user, invalidating all tokens with a
// lower version. The caller must discard their token after this call.
usersRouter.post("/logout", requireAuth, async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { stellarAddress: res.locals.stellarAddress },
      select: { id: true },
    });
    if (!user) throw new AppError(404, "User not found");

    // Increment token version for all sessions, invalidating previous tokens.
    // Rows are retained so the monotonic version sequence is preserved and a
    // revoked token can never be revived by a later login (issue #486).
    await prisma.userSession.updateMany({
      where: { userId: user.id },
      data: { tokenVersion: { increment: 1 } },
    });

    res.json({ message: "Logged out successfully" });
  } catch (err) {
    next(err);
  }
});

// GET /api/users/me/verify-email?token=... — verify email ownership (issue #233)
//
// Verifies an email address by consuming a verification token sent during signup/update.
// After verification, the user can enable notification preferences.
usersRouter.get("/me/verify-email", requireAuth, async (req, res, next) => {
  try {
    const token = String(req.query.token ?? "");
    if (!token) throw new AppError(400, "Missing verification token");

    const stellarAddress = res.locals.stellarAddress;

    // Find and validate the verification token
    const verificationToken = await prisma.emailVerificationToken.findUnique({
      where: { token },
      include: { user: { select: { stellarAddress: true } } },
    });

    if (!verificationToken) throw new AppError(404, "Invalid or expired verification token");
    if (verificationToken.expiresAt < new Date())
      throw new AppError(401, "Verification token has expired");
    if (verificationToken.user.stellarAddress !== stellarAddress)
      throw new AppError(403, "Verification token does not belong to this user");

    // Mark email as verified and update the user
    const user = await prisma.user.update({
      where: { stellarAddress },
      data: {
        email: verificationToken.email,
        emailVerifiedAt: new Date(),
      },
    });

    // Delete the used token
    await prisma.emailVerificationToken.delete({
      where: { id: verificationToken.id },
    });

    res.json({ message: "Email verified successfully", user });
  } catch (err) {
    next(err);
  }
});

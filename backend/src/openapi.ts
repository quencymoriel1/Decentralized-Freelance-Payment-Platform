/**
 * openapi.ts
 *
 * The machine-readable HTTP API description (OpenAPI 3.0), generated from the
 * same Zod schemas the routes validate with, so the spec and the validation
 * cannot drift (issue #61).
 *
 * The request bodies come straight from the route modules — `createJobSchema`
 * from `lib/schemas.ts`, and the per-route schemas that `routes/*.ts` now
 * export. A Zod schema is used in two places at once: `validate()` rejects a
 * bad request with it, and this file renders it into the document. Response
 * bodies are described here by hand, because the rows they return come from
 * Prisma models rather than Zod.
 *
 * `docsEnabled` guards mounting: the routes are served at `/api/docs` outside
 * production, so an unauthenticated API-explorer page is never exposed on a
 * deployed instance.
 *
 * Contributor notes:
 * - Adding a route means adding a `registry.registerPath` entry here; the
 *   `__tests__/openapi.test.ts` check fails if a router path is missing.
 * - Prisma `BigInt` ids (`escrowId`, `onChainId`) serialize as strings (see
 *   `lib/json.ts`), so they are typed as strings here.
 */

import { z, type ZodTypeAny } from "zod";
import {
  OpenAPIRegistry,
  OpenApiGeneratorV3,
  extendZodWithOpenApi,
  type ResponseConfig,
} from "@asteasolutions/zod-to-openapi";

type HeadersConfig = NonNullable<ResponseConfig["headers"]>;

import { config } from "./config";
import {
  deliverableUploadSchema,
  createJobSchema,
  createProposalSchema,
  transactionHistoryQuerySchema,
} from "./lib/schemas";
import { authSchema, challengeSchema, updateSchema } from "./routes/users";
import {
  buildCreateSchema,
  recordMilestonesSchema,
  reclaimMilestoneSchema,
  releaseSchema,
  releasePartialSchema,
  syncSchema as escrowSyncSchema,
  updateMilestonesSchema,
  milestonesBatchSchema,
} from "./routes/escrow";
import {
  approveSchema,
  confirmResolutionSchema,
  evidenceSchema,
  raiseSchema,
  reconcileSchema,
  resolveSchema,
  syncSchema as disputeSyncSchema,
} from "./routes/disputes";
import { submitSchema } from "./routes/reputation";
import { sendMessageSchema } from "./routes/messages";
import { verifyJobSchema } from "./routes/jobs";
import { createWebhookSchema } from "./routes/webhooks";
import { apiTimingSchema, webVitalSchema } from "./routes/telemetry";

// Patches `z` so schemas can be annotated/registered. Called once, before any
// schema below is registered.
extendZodWithOpenApi(z);

/** Serve `/api/docs` in development, test, or when explicitly enabled via ENABLE_API_DOCS (issue #263). */
export const docsEnabled = config.NODE_ENV !== "production" || config.ENABLE_API_DOCS;

const registry = new OpenAPIRegistry();

registry.registerComponent("securitySchemes", "bearerAuth", {
  type: "http",
  scheme: "bearer",
  bearerFormat: "JWT",
  description:
    "JWT issued by POST /api/users/auth after the wallet signs a challenge nonce.",
});

// ---------------------------------------------------------------------------
// Rate Limiting Header Components (Issue #262)
// ---------------------------------------------------------------------------

registry.registerComponent("headers", "RateLimit-Limit", {
  description: "The maximum number of requests allowed within the rate limit window.",
  schema: { type: "integer", example: 100 },
});

registry.registerComponent("headers", "RateLimit-Remaining", {
  description: "The number of remaining requests allowed within the current rate limit window.",
  schema: { type: "integer", example: 95 },
});

registry.registerComponent("headers", "RateLimit-Reset", {
  description: "The remaining time until the current rate limit window resets, in seconds.",
  schema: { type: "integer", example: 60 },
});

registry.registerComponent("headers", "Retry-After", {
  description:
    "The number of seconds to wait before retrying the request after encountering an HTTP 429 status. Clients should use exponential backoff with jitter.",
  schema: { type: "integer", example: 60 },
});

// ---------------------------------------------------------------------------
// Component schemas
// ---------------------------------------------------------------------------

const jobStatus = z.enum([
  "CREATED",
  "FUNDED",
  "ACTIVE",
  "COMPLETED",
  "DISPUTED",
  "REFUNDED",
  "CANCELLED",
]);
const milestoneStatus = z.enum(["PENDING", "RELEASED"]);
const disputeStatus = z.enum([
  "PENDING",
  "RAISED",
  "UNDER_REVIEW",
  "RESOLVED",
  "REFUNDED",
]);

const publicUser = registry.register(
  "User",
  z.object({
    id: z.string(),
    stellarAddress: z.string().describe("Stellar account (G…)"),
    displayName: z.string().nullable(),
    bio: z.string().nullable(),
    createdAt: z.string().datetime(),
  }),
);

const milestone = registry.register(
  "Milestone",
  z.object({
    id: z.string(),
    jobId: z.string(),
    index: z.number().int().describe("Zero-based position in the job's breakdown"),
    amount: z
      .string()
      .describe(
        "Whole units of the job's asset as a decimal string, at the asset's configured precision " +
          "(e.g. \"12.5000000\" for a 7-decimal asset). Never a JSON number: values are parsed " +
          "exactly and inputs with more fractional digits than the asset supports are rejected.",
      ),
    description: z.string().nullable(),
    status: milestoneStatus,
    deadline: z.string().datetime().nullable(),
    releasedAt: z.string().datetime().nullable(),
  }),
);

const pendingMilestoneUpdate = registry.register(
  "PendingMilestoneUpdate",
  z.object({
    id: z.string(),
    escrowId: z.string(),
    txHash: z.string().describe("Signed transaction hash awaiting on-chain confirmation"),
    status: z
      .enum(["PENDING", "CONFIRMED", "FAILED"])
      .describe("PENDING until the update_milestones transaction is verified on-chain"),
    milestones: z
      .array(
        z.object({
          index: z.number().int(),
          amount: z.string().describe("Decimal string in whole asset units, at asset precision"),
          deadline: z.string().datetime().nullable(),
        }),
      )
      .describe("Proposed milestones; not active until status is CONFIRMED"),
    createdAt: z.string().datetime(),
    confirmedAt: z.string().datetime().nullable(),
  }),
);

const job = registry.register(
  "Job",
  z.object({
    id: z.string(),
    escrowId: z.string().nullable().describe("On-chain escrow id, once funded"),
    title: z.string(),
    description: z.string(),
    status: jobStatus,
    asset: z.string().describe("Asset symbol the job pays in (e.g. XLM)"),
    clientId: z.string(),
    freelancerId: z.string().nullable(),
    totalAmount: z
      .string()
      .describe("Sum of the milestones, in whole units of `asset` — not USDC"),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    expiresAt: z.string().datetime().nullable(),
    isVerified: z.boolean().default(false),
    verificationSource: z.string().nullable().optional(),
    milestones: z.array(milestone).optional(),
    client: publicUser.optional(),
    freelancer: publicUser.nullable().optional(),
  }),
);

const dispute = registry.register(
  "Dispute",
  z.object({
    id: z.string(),
    jobId: z.string(),
    onChainId: z.string().nullable(),
    raisedByAddress: z.string(),
    reason: z.string(),
    status: disputeStatus,
    clientShare: z.string().nullable(),
    freelancerShare: z.string().nullable(),
    raiseTxHash: z.string().nullable().optional(),
    resolvedTxHash: z.string().nullable().optional(),
    resolvedByAddress: z.string().nullable().optional(),
    onChainVerifiedAt: z.string().datetime().nullable().optional(),
    verificationEvidence: z.record(z.string(), z.unknown()).nullable().optional(),
    createdAt: z.string().datetime(),
    resolvedAt: z.string().datetime().nullable(),
  }),
);

const disputeEvidence = registry.register(
  "DisputeEvidence",
  z.object({
    id: z.string(),
    disputeId: z.string(),
    note: z.string().nullable(),
    fileName: z.string().nullable(),
    fileUrl: z.string().nullable(),
    fileSize: z.number().int().nullable(),
    fileType: z.string().nullable(),
    checksum: z.string().nullable(),
    hasInlineContent: z.boolean(),
    contentUrl: z.string().nullable(),
    createdAt: z.string().datetime(),
    author: z.object({
      stellarAddress: z.string(),
      displayName: z.string().nullable(),
    }),
  }),
);

const disputeEvidenceLimits = z.object({
  maxItems: z.number().int(),
  maxBytesPerItem: z.number().int(),
  maxTotalBytes: z.number().int(),
});

const disputeEvidenceUsage = z.object({
  items: z.number().int(),
  totalBytes: z.number().int(),
});

const disputeEvidencePage = z.object({
  evidence: z.array(disputeEvidence),
  pageInfo: z.object({
    limit: z.number().int(),
    hasMore: z.boolean(),
    nextCursor: z.string().nullable(),
  }),
  limits: disputeEvidenceLimits,
  usage: disputeEvidenceUsage,
});

const disputeApproval = z.object({
  id: z.string(),
  panelVersion: z.number().int(),
  arbitrator: z.string(),
  clientShare: z.string(),
  freelancerShare: z.string(),
  txHash: z.string().nullable(),
  ledger: z.number().int(),
  eventId: z.string(),
  approvedAt: z.string().datetime(),
  validForActivePanel: z.boolean(),
});

const rating = registry.register(
  "Rating",
  z.object({
    id: z.string(),
    jobId: z.string(),
    score: z.number().int().min(1).max(5),
    comment: z.string().nullable(),
    createdAt: z.string().datetime(),
  }),
);

const message = registry.register(
  "Message",
  z.object({
    id: z.string(),
    jobId: z.string(),
    senderId: z.string(),
    body: z.string(),
    createdAt: z.string().datetime(),
    readAt: z.string().datetime().nullable().describe("When the recipient read it; null = unread"),
  }),
);

/** A message as the conversation view returns it: with its sender's address. */
const conversationMessage = registry.register(
  "ConversationMessage",
  message.extend({
    sender: z.object({ stellarAddress: z.string(), displayName: z.string().nullable() }),
  }),
);

/** Every `POST /build/*` route answers with an unsigned transaction. */
const unsignedTransaction = registry.register(
  "UnsignedTransaction",
  z.object({
    xdr: z.string().describe("Assembled, unsigned transaction XDR — sign it in the wallet"),
  }),
);

export const apiError = registry.register(
  "ApiError",
  z.object({ error: z.string() }),
);

export const rateLimitError = registry.register(
  "RateLimitError",
  z.object({
    error: z.string().describe("Human-readable rate limit rejection message with backoff instructions"),
  }),
);

export const rateLimitHeaders: HeadersConfig = {
  "RateLimit-Limit": {
    description: "The maximum number of requests allowed within the rate limit window.",
    schema: { type: "integer", example: 100 },
  },
  "RateLimit-Remaining": {
    description: "The number of remaining requests allowed within the current rate limit window.",
    schema: { type: "integer", example: 95 },
  },
  "RateLimit-Reset": {
    description: "The remaining time until the current rate limit window resets, in seconds.",
    schema: { type: "integer", example: 60 },
  },
  "Retry-After": {
    description:
      "Number of seconds to wait before retrying the request after encountering an HTTP 429 status. Clients should implement exponential backoff with jitter.",
    schema: { type: "integer", example: 60 },
  },
};

const jobListQuery = z.object({
  status: jobStatus.optional(),
  client: z.string().optional().describe("Filter by client Stellar address"),
  freelancer: z.string().optional().describe("Filter by freelancer Stellar address"),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().default(20),
});

const webhookSubscription = registry.register(
  "WebhookSubscription",
  z.object({
    id: z.string(),
    url: z.string().url(),
    secret: z.string(),
    events: z.array(z.string()),
    isActive: z.boolean(),
    userId: z.string().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  }),
);

/** A `{ xdr }` response shared by every transaction-building route, with standard rate-limit headers. */
const json = (schema: ZodTypeAny, description: string, headers?: HeadersConfig) => ({
  description,
  ...(headers ? { headers } : {}),
  content: { "application/json": { schema } },
});

const errors = {
  400: {
    description:
      "The request was rejected (validation or a mapped contract error). Monetary amounts must be " +
      "decimal strings (or base-unit integers where documented) with no more fractional digits than " +
      "the asset's configured decimals; excess precision, scientific notation, negative/zero values " +
      "where disallowed and values exceeding i128 bounds are rejected explicitly rather than truncated.",
  },
  401: { description: "Missing, invalid or expired bearer token" },
  403: { description: "The caller is authenticated but not allowed to do this" },
  404: { description: "The referenced job, dispute or user does not exist" },
  409: { description: "The resource is not in a state that allows this action yet" },
  429: {
    description:
      "Too many requests. The client exceeded the allowed rate limit quota (100 req/min global limit or dedicated auth limits). Inspect the `Retry-After` header and wait before retrying with exponential backoff and jitter.",
    headers: rateLimitHeaders,
    content: {
      "application/json": {
        schema: rateLimitError,
      },
    },
  },
};

const auth = [{ bearerAuth: [] }];

registry.registerPath({
  method: "get",
  path: "/health",
  tags: ["System"],
  summary: "Liveness probe",
  responses: { 200: json(z.object({ status: z.string() }), "The service is up") },
});

registry.registerPath({
  method: "get",
  path: "/ready",
  tags: ["System"],
  summary: "Readiness probe",
  responses: { 200: json(z.object({ status: z.string() }), "The service is ready to accept traffic") },
});

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

registry.registerPath({
  method: "get",
  path: "/api/users/challenge",
  tags: ["Users"],
  summary: "Issue a single-use nonce for SEP-53 signing",
  description:
    "GET and POST share a limit of up to 10 challenges per minute per IP. Clients must back off when receiving HTTP 429.",
  request: { query: z.object({ address: z.string().describe("Stellar account (G…)") }) },
  responses: {
    200: json(z.object({ nonce: z.string() }), "The nonce, valid for 60 seconds", rateLimitHeaders),
    400: errors[400],
    429: errors[429],
  },
});

registry.registerPath({
  method: "post",
  path: "/api/users/challenge",
  tags: ["Users"],
  summary: "Issue a single-use nonce for SEP-53 signing",
  description: "Shares the GET challenge endpoint's per-IP rate limit.",
  request: { body: { content: { "application/json": { schema: challengeSchema } } } },
  responses: {
    200: json(z.object({ nonce: z.string() }), "The nonce, valid for 60 seconds", rateLimitHeaders),
    400: errors[400],
    429: errors[429],
  },
});

registry.registerPath({
  method: "post",
  path: "/api/users/auth",
  tags: ["Users"],
  summary: "Verify a signed challenge and return a JWT",
  description:
    "Verifies a signature and returns a signed JWT. Rate limited per IP (AUTH_RATE_LIMIT_MAX / AUTH_RATE_LIMIT_WINDOW_MS). Clients must observe RateLimit-* response headers and back off when receiving HTTP 429.",
  request: { body: { content: { "application/json": { schema: authSchema } } } },
  responses: {
    200: json(z.object({ token: z.string(), user: publicUser }), "Authenticated", rateLimitHeaders),
    401: errors[401],
    429: errors[429],
  },
});

registry.registerPath({
  method: "get",
  path: "/api/users/{address}",
  tags: ["Users"],
  summary: "Get a public profile",
  request: { params: z.object({ address: z.string() }) },
  responses: { 200: json(publicUser, "The user"), 404: errors[404] },
});

registry.registerPath({
  method: "get",
  path: "/api/users/me",
  tags: ["Users"],
  summary: "Get your own profile",
  security: auth,
  responses: { 200: json(publicUser, "The authenticated user"), 401: errors[401] },
});

registry.registerPath({
  method: "get",
  path: "/api/users/me/export",
  tags: ["Users"],
  summary: "Export personal data archive (GDPR / CCPA)",
  description:
    "Returns a structured JSON export of all personal profile information, proposals, deliverables metadata, ratings, and chat history.",
  security: auth,
  responses: {
    200: json(
      z.object({
        exportedAt: z.string().datetime(),
        profile: z.record(z.string(), z.unknown()),
        jobs: z.record(z.string(), z.unknown()),
        proposals: z.array(z.unknown()),
        messages: z.array(z.unknown()),
        deliverables: z.array(z.unknown()),
        ratings: z.record(z.string(), z.unknown()),
        savedJobs: z.array(z.unknown()),
        notifications: z.array(z.unknown()),
      }),
      "The user's personal data export archive",
    ),
    401: errors[401],
    404: errors[404],
  },
});

registry.registerPath({
  method: "get",
  path: "/api/users/me/verify-email",
  tags: ["Users"],
  summary: "Verify ownership of an email address",
  description:
    "Consumes the single-use token sent by email and records the address on the authenticated user.",
  security: auth,
  request: { query: z.object({ token: z.string() }) },
  responses: {
    200: json(z.object({ message: z.string(), user: publicUser }), "Email verified"),
    400: errors[400],
    401: errors[401],
    403: errors[403],
    404: errors[404],
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/users/me",
  tags: ["Users"],
  summary: "Erase account and redact personal data (GDPR / CCPA)",
  description:
    "Redacts personal identifiable information (email, displayName, bio) and deletes unassociated off-chain drafts and personal alerts, while preserving on-chain escrow integrity.",
  security: auth,
  responses: {
    200: json(
      z.object({
        message: z.string(),
        stellarAddress: z.string(),
        redacted: z.boolean(),
      }),
      "Account data erased and personal details redacted",
    ),
    401: errors[401],
    404: errors[404],
  },
});

registry.registerPath({
  method: "post",
  path: "/api/users/logout",
  tags: ["Users"],
  summary: "Revoke the current session",
  description:
    "Increments the user's session token version, invalidating every token issued before this call.",
  security: auth,
  responses: {
    200: json(z.object({ message: z.string() }), "The session was revoked"),
    401: errors[401],
    404: errors[404],
  },
});

registry.registerPath({
  method: "put",
  path: "/api/users/me",
  tags: ["Users"],
  summary: "Update your own profile",
  security: auth,
  request: { body: { content: { "application/json": { schema: updateSchema } } } },
  responses: {
    200: json(publicUser, "The updated user"),
    400: errors[400],
    401: errors[401],
    404: errors[404],
  },
});

const freelancerProfile = z.object({
  id: z.string(),
  stellarAddress: z.string(),
  displayName: z.string().nullable(),
  bio: z.string().nullable(),
  createdAt: z.date().or(z.string()),
  averageScore: z.number(),
  totalRatings: z.number().int(),
  completedJobsCount: z.number().int(),
  totalJobsCount: z.number().int(),
});

registry.registerPath({
  method: "get",
  path: "/api/users/freelancers",
  tags: ["Users"],
  summary: "Browse freelancers directory",
  responses: {
    200: json(
      z.object({
        freelancers: z.array(freelancerProfile),
        total: z.number().int(),
        page: z.number().int(),
        limit: z.number().int(),
        totalPages: z.number().int(),
      }),
      "Directory page",
    ),
  },
});

registry.registerPath({
  method: "get",
  path: "/api/users",
  tags: ["Users"],
  summary: "Browse freelancers directory (alias)",
  responses: {
    200: json(
      z.object({
        freelancers: z.array(freelancerProfile),
        total: z.number().int(),
        page: z.number().int(),
        limit: z.number().int(),
        totalPages: z.number().int(),
      }),
      "Directory page",
    ),
  },
});

registry.registerPath({
  method: "get",
  path: "/api/users/{address}/transactions",
  tags: ["Users"],
  summary: "On-chain history for the user's escrows",
  request: {
    params: z.object({ address: z.string() }),
    query: transactionHistoryQuerySchema,
  },
  responses: {
    200: json(
      z.object({
        data: z.array(
          z.object({
            id: z.string(),
            escrowId: z.string(),
            action: z.string(),
            amount: z.string().nullable(),
            asset: z.string().nullable(),
            txHash: z.string().nullable(),
            ledger: z.number().int(),
            createdAt: z.string().datetime(),
          }),
        ),
        pagination: z.object({
          page: z.number().int(),
          limit: z.number().int(),
          total: z.number().int(),
          totalPages: z.number().int(),
        }),
      }),
      "Paginated transaction history",
    ),
  },
});

registry.registerPath({
  method: "get",
  path: "/api/users/{address}/reminders",
  tags: ["Users"],
  summary: "Milestones that are due soon or overdue",
  request: {
    params: z.object({ address: z.string() }),
    query: z.object({ withinHours: z.coerce.number().optional() }),
  },
  responses: {
    200: json(
      z.array(
        z.object({
          jobId: z.string(),
          title: z.string(),
          escrowId: z.string().nullable(),
          milestoneIndex: z.number().int(),
          description: z.string().nullable(),
          amount: z.string(),
          deadline: z.string(),
          kind: z.enum(["overdue", "due-soon"]),
          role: z.enum(["client", "freelancer"]),
        }),
      ),
      "Milestone reminders",
    ),
  },
});

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

registry.registerPath({
  method: "get",
  path: "/api/jobs",
  tags: ["Jobs"],
  summary: "List jobs with status filters and pagination",
  request: { query: jobListQuery },
  responses: {
    200: json(
      z.object({
        data: z.array(job),
        pagination: z.object({
          total: z.number().int().describe("Jobs matching the filters, across all pages"),
          page: z.number().int(),
          limit: z.number().int(),
          totalPages: z.number().int(),
          hasMore: z.boolean().describe("Whether a later page has more jobs"),
        }),
      }),
      "A page of jobs plus pagination metadata",
    ),
  },
});

registry.registerPath({
  method: "post",
  path: "/api/jobs",
  tags: ["Jobs"],
  summary: "Create the off-chain job record",
  description:
    "Stores the metadata; the escrow itself is created on-chain with POST /api/escrow/build/create.",
  security: auth,
  request: { body: { content: { "application/json": { schema: createJobSchema } } } },
  responses: {
    201: json(job, "The created job"),
    400: errors[400],
    401: errors[401],
    404: errors[404],
  },
});

registry.registerPath({
  method: "get",
  path: "/api/jobs/by-escrow/{escrowId}",
  tags: ["Jobs"],
  summary: "Get a job by its on-chain escrow id",
  description:
    "Looks up the off-chain job whose `escrowId` matches, without paging through the job list.",
  request: {
    params: z.object({ escrowId: z.string().describe("On-chain escrow id (u64 as a decimal string)") }),
  },
  responses: {
    200: json(job, "The job, with its milestones, client and freelancer"),
    400: errors[400],
    404: errors[404],
  },
});

registry.registerPath({
  method: "get",
  path: "/api/jobs/{id}",
  tags: ["Jobs"],
  summary: "Get a job with its milestones, dispute and ratings",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    200: json(
      job.extend({ disputes: z.array(dispute), ratings: z.array(rating) }),
      "The job",
    ),
    404: errors[404],
  },
});

const proposal = z.object({
  id: z.string(),
  jobId: z.string(),
  freelancerId: z.string(),
  coverLetter: z.string().nullable(),
  proposedRate: z.string().nullable(),
  status: z.enum(["PENDING", "ACCEPTED", "REJECTED"]),
  createdAt: z.date().or(z.string()),
});

registry.registerPath({
  method: "get",
  path: "/api/jobs/{id}/proposals",
  tags: ["Jobs"],
  summary: "List the proposals submitted for a job (client: all; applicant: own only)",
  security: auth,
  request: { params: z.object({ id: z.string() }) },
  responses: {
    200: json(z.array(proposal), "The job's proposals"),
    401: errors[401],
    403: errors[403],
    404: errors[404],
  },
});

registry.registerPath({
  method: "post",
  path: "/api/jobs/{id}/proposals",
  tags: ["Jobs"],
  summary: "Apply to an open job",
  security: auth,
  request: {
    params: z.object({ id: z.string() }),
    body: { content: { "application/json": { schema: createProposalSchema } } },
  },
  responses: {
    201: json(proposal, "The submitted proposal"),
    400: errors[400],
    401: errors[401],
    404: errors[404],
  },
});

registry.registerPath({
  method: "post",
  path: "/api/jobs/{jobId}/milestones/{index}/deliverables",
  tags: ["Jobs"],
  summary: "Attach a deliverable to a milestone (assigned freelancer only)",
  description: "Submit a base64 data URL for a PDF, PNG, JPEG or ZIP file up to 5 MiB.",
  security: auth,
  request: {
    params: z.object({ jobId: z.string(), index: z.coerce.number().int() }),
    body: { content: { "application/json": { schema: deliverableUploadSchema } } },
  },
  responses: { 201: json(z.object({ id: z.string() }), "The deliverable"), 400: errors[400] },
});

registry.registerPath({
  method: "get",
  path: "/api/jobs/{jobId}/milestones/{index}/deliverables",
  tags: ["Jobs"],
  summary: "List a milestone's deliverables (client, assigned freelancer or arbitrator only)",
  security: auth,
  request: { params: z.object({ jobId: z.string(), index: z.coerce.number().int() }) },
  responses: {
    200: json(z.array(z.object({ id: z.string() })), "The deliverables"),
    401: errors[401],
    403: errors[403],
    404: errors[404],
  },
});

registry.registerPath({
  method: "put",
  path: "/api/jobs/{id}/assign",
  tags: ["Jobs"],
  summary: "Assign a freelancer to a job (client only)",
  security: auth,
  request: {
    params: z.object({ id: z.string() }),
    body: { content: { "application/json": { schema: z.object({ freelancerAddress: z.string() }) } } },
  },
  responses: {
    200: json(job, "The updated job"),
    401: errors[401],
    403: errors[403],
    404: errors[404],
  },
});

registry.registerPath({
  method: "post",
  path: "/api/jobs/{id}/cancel",
  tags: ["Jobs"],
  summary: "Cancel an unfunded job (client only)",
  description:
    "Withdraws a CREATED job that has no on-chain escrow. Cancelled jobs are hidden from the default listing; a repeat call is idempotent.",
  security: auth,
  request: { params: z.object({ id: z.string() }) },
  responses: {
    200: json(job, "The cancelled job"),
    401: errors[401],
    403: errors[403],
    404: errors[404],
    409: errors[409],
  },
});

registry.registerPath({
  method: "patch",
  path: "/api/jobs/{id}/verify",
  tags: ["Jobs"],
  summary: "Update grant / project verification status (admin only)",
  security: auth,
  request: {
    params: z.object({ id: z.string() }),
    body: { content: { "application/json": { schema: verifyJobSchema } } },
  },
  responses: {
    200: json(job, "The verified job"),
    400: errors[400],
    401: errors[401],
    403: errors[403],
    404: errors[404],
  },
});

registry.registerPath({
  method: "get",
  path: "/api/jobs/tags",
  tags: ["Jobs"],
  summary: "Curated skill tags list",
  responses: {
    200: json(
      z.array(z.object({ slug: z.string(), label: z.string() })),
      "Skill tags list",
    ),
  },
});

registry.registerPath({
  method: "get",
  path: "/api/jobs/saved",
  tags: ["Jobs"],
  summary: "Get bookmarked jobs for the authenticated user",
  security: auth,
  responses: {
    200: json(z.array(job), "Bookmarked jobs"),
    401: errors[401],
  },
});

registry.registerPath({
  method: "post",
  path: "/api/jobs/{id}/save",
  tags: ["Jobs"],
  summary: "Bookmark a job",
  security: auth,
  request: { params: z.object({ id: z.string() }) },
  responses: {
    200: json(z.object({ saved: z.boolean() }), "Bookmark created"),
    401: errors[401],
    404: errors[404],
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/jobs/{id}/save",
  tags: ["Jobs"],
  summary: "Remove a job bookmark",
  security: auth,
  request: { params: z.object({ id: z.string() }) },
  responses: {
    200: json(z.object({ saved: z.boolean() }), "Bookmark removed"),
    401: errors[401],
    404: errors[404],
  },
});

// ---------------------------------------------------------------------------
// Escrow (build unsigned transactions)
// ---------------------------------------------------------------------------

registry.registerPath({
  method: "post",
  path: "/api/escrow/build/create",
  tags: ["Escrow"],
  summary: "Build escrow.create",
  security: auth,
  request: { body: { content: { "application/json": { schema: buildCreateSchema } } } },
  responses: { 200: json(unsignedTransaction, "Unsigned transaction"), 400: errors[400], 401: errors[401], 403: errors[403], 404: errors[404] },
});

registry.registerPath({
  method: "post",
  path: "/api/escrow/build/fund",
  tags: ["Escrow"],
  summary: "Build escrow.fund",
  security: auth,
  request: { body: { content: { "application/json": { schema: z.object({ escrowId: z.number().int().nonnegative() }) } } } },
  responses: { 200: json(unsignedTransaction, "Unsigned transaction"), 400: errors[400], 401: errors[401] },
});

registry.registerPath({
  method: "post",
  path: "/api/escrow/build/cancel",
  tags: ["Escrow"],
  summary: "Build escrow.cancel",
  description:
    "The client closes an unfunded `Created` escrow on-chain; it becomes `Cancelled`.",
  security: auth,
  request: { body: { content: { "application/json": { schema: escrowSyncSchema } } } },
  responses: { 200: json(unsignedTransaction, "Unsigned transaction"), 400: errors[400], 401: errors[401] },
});

registry.registerPath({
  method: "post",
  path: "/api/escrow/build/release",
  tags: ["Escrow"],
  summary: "Build escrow.release_milestone",
  security: auth,
  request: { body: { content: { "application/json": { schema: releaseSchema } } } },
  responses: { 200: json(unsignedTransaction, "Unsigned transaction"), 400: errors[400], 401: errors[401] },
});

registry.registerPath({
  method: "post",
  path: "/api/escrow/build/release-partial",
  tags: ["Escrow"],
  summary: "Build escrow.release_partial",
  description:
    "The client releases part of a milestone; `amount` is a decimal string in whole asset units, parsed " +
    "exactly using the asset's configured decimals (never a JS float). Inputs with more fractional " +
    "digits than the asset supports, scientific notation, or values outside i128 bounds are rejected.",
  security: auth,
  request: { body: { content: { "application/json": { schema: releasePartialSchema } } } },
  responses: {
    200: json(unsignedTransaction, "Unsigned transaction"),
    400: errors[400],
    401: errors[401],
    403: errors[403],
    404: errors[404],
  },
});

registry.registerPath({
  method: "post",
  path: "/api/escrow/build/reclaim",
  tags: ["Escrow"],
  summary: "Build escrow.reclaim_expired",
  security: auth,
  request: { body: { content: { "application/json": { schema: escrowSyncSchema } } } },
  responses: { 200: json(unsignedTransaction, "Unsigned transaction"), 400: errors[400], 401: errors[401] },
});

registry.registerPath({
  method: "post",
  path: "/api/escrow/build/reclaim-dispute",
  tags: ["Escrow"],
  summary: "Build escrow.reclaim_after_dispute_timeout",
  description:
    "The client-only escape hatch once the configured dispute timelock passes with no ruling.",
  security: auth,
  request: { body: { content: { "application/json": { schema: escrowSyncSchema } } } },
  responses: { 200: json(unsignedTransaction, "Unsigned transaction"), 400: errors[400], 401: errors[401] },
});

registry.registerPath({
  method: "post",
  path: "/api/escrow/build/reclaim-milestone",
  tags: ["Escrow"],
  summary: "Build escrow.reclaim_milestone",
  description:
    "The client reclaims one overdue milestone's unreleased remainder once that milestone's own deadline has passed.",
  security: auth,
  request: { body: { content: { "application/json": { schema: reclaimMilestoneSchema } } } },
  responses: { 200: json(unsignedTransaction, "Unsigned transaction"), 400: errors[400], 401: errors[401] },
});

registry.registerPath({
  method: "post",
  path: "/api/escrow/build/update-milestones",
  tags: ["Escrow"],
  summary: "Build escrow.update_milestones (client, before funding)",
  description:
    "Milestone amounts are decimal strings at the asset's configured precision (or base-unit integers " +
    "where documented); excess precision, scientific notation and out-of-range values are rejected. " +
    "Deadlines must satisfy the contract's milestone deadline rules.",
  security: auth,
  request: { body: { content: { "application/json": { schema: updateMilestonesSchema } } } },
  responses: { 200: json(unsignedTransaction, "Unsigned transaction"), 400: errors[400], 401: errors[401], 403: errors[403], 404: errors[404] },
});

registry.registerPath({
  method: "post",
  path: "/api/escrow/build/milestones-batch",
  tags: ["Escrow"],
  summary: "Build batch milestone update transaction (client, before funding, issue #266)",
  description:
    "Milestone amounts are decimal strings at the asset's configured precision (or base-unit integers " +
    "where documented); excess precision, scientific notation and out-of-range values are rejected.",
  security: auth,
  request: { body: { content: { "application/json": { schema: milestonesBatchSchema } } } },
  responses: {
    200: json(
      z.object({ xdr: z.string(), milestones: z.array(z.record(z.string(), z.unknown())) }),
      "Unsigned transaction with resulting milestones",
    ),
    400: errors[400],
    401: errors[401],
    403: errors[403],
    404: errors[404],
  },
});

registry.registerPath({
  method: "put",
  path: "/api/escrow/{escrowId}/milestones",
  tags: ["Escrow"],
  summary: "Record a confirmed milestone edit",
  description:
    "Requires the signed `update_milestones` transaction hash. The on-chain transaction/event/state is " +
    "verified before any DB milestone rows are activated; until then the edit is stored as a pending " +
    "update intent and the job's active milestones are unchanged. Retries with the same tx hash are " +
    "idempotent. Amounts are decimal strings at the asset's configured precision (or base-unit integers " +
    "where documented); excess precision and out-of-range values are rejected.",
  security: auth,
  request: {
    params: z.object({ escrowId: z.string() }),
    body: { content: { "application/json": { schema: recordMilestonesSchema } } },
  },
  responses: {
    200: json(
      job.extend({ pendingMilestoneUpdate: pendingMilestoneUpdate.nullable().optional() }),
      "The job with its active milestones and, when confirmation is still pending, the pending update intent",
    ),
    202: json(
      z.object({ pendingMilestoneUpdate }),
      "The update intent was recorded and is awaiting on-chain confirmation; active milestones are unchanged",
    ),
    400: errors[400],
    401: errors[401],
    403: errors[403],
    404: errors[404],
    409: errors[409],
  },
});

registry.registerPath({
  method: "post",
  path: "/api/escrow/sync/{jobId}",
  tags: ["Escrow"],
  summary: "Link an on-chain escrow id to a job record",
  security: auth,
  request: {
    params: z.object({ jobId: z.string() }),
    body: { content: { "application/json": { schema: escrowSyncSchema } } },
  },
  responses: { 200: json(job, "The updated job"), 401: errors[401], 404: errors[404] },
});

registry.registerPath({
  method: "get",
  path: "/api/escrow/{escrowId}/receipt",
  tags: ["Escrow"],
  summary: "Get escrow receipt",
  description:
    "Totals are computed from on-chain base units (released, reclaimed/refunded and dispute shares) and " +
    "conserved against the deposited amount. Reclaimed funds are reported separately and never counted " +
    "as freelancer released earnings. Dispute resolution shares are loaded from the dispute records and " +
    "rendered in the response.",
  request: { params: z.object({ escrowId: z.string() }) },
  responses: {
    200: {
      ...json(
        z.object({
          escrowId: z.string(),
          asset: z.string(),
          decimals: z.number().int().describe("Configured decimals for the asset"),
          deposited: z.string().describe("Total deposited, as a decimal string in whole asset units"),
          released: z.string().describe("Total released to the freelancer, excluding reclaimed funds"),
          reclaimed: z.string().describe("Total reclaimed/refunded to the client"),
          disputes: z
            .array(
              z.object({
                id: z.string(),
                status: disputeStatus,
                clientShare: z.string().nullable().describe("Client share in whole asset units"),
                freelancerShare: z.string().nullable().describe("Freelancer share in whole asset units"),
                resolvedAt: z.string().datetime().nullable(),
              }),
            )
            .describe("Dispute records and their on-chain resolution shares"),
        }),
        "Escrow receipt",
      ),
      headers: {
        ETag: { schema: { type: "string" }, description: "Entity tag for caching" },
        "Cache-Control": { schema: { type: "string" }, description: "Cache control directives" },
      },
    },
    304: { description: "Not Modified - payload has not changed since previous request" },
    400: errors[400],
    404: errors[404],
  },
});

// ---------------------------------------------------------------------------
// Disputes
// ---------------------------------------------------------------------------

registry.registerPath({
  method: "post",
  path: "/api/disputes",
  tags: ["Disputes"],
  summary: "Record a dispute and build escrow.open_dispute (idempotent per job)",
  security: auth,
  request: { body: { content: { "application/json": { schema: raiseSchema } } } },
  responses: {
    201: json(
      z.object({ dispute, xdr: z.string().nullable() }),
      "The dispute row and its unsigned transaction (xdr is null when an existing row is returned)",
    ),
    400: errors[400],
    401: errors[401],
    403: errors[403],
    404: errors[404],
  },
});

registry.registerPath({
  method: "post",
  path: "/api/disputes/reconcile",
  tags: ["Disputes"],
  summary: "Recover or link the on-chain dispute for a job",
  description:
    "Resolves the dispute id from the request or `dispute_for(escrow)`, verifies on-chain ownership, and upserts one dispute row per job. Idempotent and conflict-safe.",
  security: auth,
  request: {
    body: { content: { "application/json": { schema: reconcileSchema } } },
  },
  responses: {
    200: json(
      z.object({
        dispute,
        reconciled: z.boolean(),
        onChainId: z.string(),
        verifiedAt: z.string().datetime(),
      }),
      "The reconciled dispute",
    ),
    400: errors[400],
    401: errors[401],
    403: errors[403],
    404: errors[404],
    409: errors[409],
  },
});

registry.registerPath({
  method: "get",
  path: "/api/disputes/economics",
  tags: ["Disputes"],
  summary: "Read admin-configured dispute bond and active-dispute limit",
  description:
    "Reads `dispute_bond()` and `max_active_disputes()` from the escrow contract. Returns 502 when the chain cannot be read rather than fabricated defaults.",
  responses: {
    200: json(
      z.object({
        bondAmount: z.string(),
        maxActiveDisputesPerAddress: z.number().int(),
        asset: z.string(),
      }),
      "Configured anti-griefing economics",
    ),
    502: { description: "Escrow economics read failed" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/disputes/{id}/approvals",
  tags: ["Disputes"],
  summary: "List indexed arbitrator approvals and the active panel consensus",
  description:
    "Approvals are persisted from on-chain `approved` events and keyed by dispute, panel version and arbitrator. Includes live `panelVersion`, `threshold` and `panel`; returns 502 if the dispute contract cannot be read.",
  request: { params: z.object({ id: z.string() }) },
  responses: {
    200: json(
      z.object({
        disputeId: z.string(),
        onChainId: z.string(),
        panelVersion: z.number().int(),
        threshold: z.number().int(),
        panel: z.array(z.string()),
        approvals: z.array(disputeApproval),
      }),
      "Approval audit trail and active consensus configuration",
    ),
    404: errors[404],
    502: { description: "Dispute contract read failed" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/disputes/{id}",
  tags: ["Disputes"],
  summary: "Get a dispute with its job",
  request: { params: z.object({ id: z.string() }) },
  responses: { 200: json(dispute, "The dispute"), 404: errors[404] },
});

registry.registerPath({
  method: "get",
  path: "/api/disputes/{id}/evidence",
  tags: ["Disputes"],
  summary: "List notes and attachments attached to a dispute (paginated, bounded)",
  description:
    "Visible to the job's client and freelancer and to configured arbitrators; everyone else receives 403. Returns metadata only (inline data-URL payloads are stripped and fetched via contentUrl), plus cursor pageInfo, per-dispute limits and current usage. Evidence is immutable after arbitration starts.",
  security: auth,
  request: {
    params: z.object({ id: z.string() }),
    query: z.object({
      limit: z.coerce.number().int().min(1).max(50).optional(),
      cursor: z.string().optional(),
    }),
  },
  responses: {
    200: json(disputeEvidencePage, "One page of evidence metadata, limits and usage"),
    400: errors[400],
    401: errors[401],
    403: errors[403],
    404: errors[404],
  },
});

registry.registerPath({
  method: "get",
  path: "/api/disputes/{id}/evidence/{evidenceId}/content",
  tags: ["Disputes"],
  summary: "Download one inline evidence attachment's bytes",
  description:
    "Same authorization as the evidence list. Serves inline data-URL attachments on demand; external http(s) attachments keep their direct URL in the listing metadata.",
  security: auth,
  request: {
    params: z.object({ id: z.string(), evidenceId: z.string() }),
  },
  responses: {
    200: { description: "Raw attachment bytes" },
    401: errors[401],
    403: errors[403],
    404: errors[404],
  },
});

registry.registerPath({
  method: "post",
  path: "/api/disputes/{id}/evidence",
  tags: ["Disputes"],
  summary: "Add a note and/or attachment to a dispute (either party, before arbitration)",
  description:
    "Enforced transactionally under a per-dispute advisory lock: max 30 items and 20 MiB aggregate attachments per dispute, max 2 MiB per item. Exceeding a quota returns a typed 4xx (EVIDENCE_COUNT_LIMIT, EVIDENCE_BYTES_LIMIT, EVIDENCE_ITEM_TOO_LARGE).",
  security: auth,
  request: {
    params: z.object({ id: z.string() }),
    body: { content: { "application/json": { schema: evidenceSchema } } },
  },
  responses: {
    201: json(
      z.object({
        evidence: disputeEvidence,
        usage: disputeEvidenceUsage,
        limits: disputeEvidenceLimits,
      }),
      "The recorded evidence with updated quota usage",
    ),
    400: errors[400],
    401: errors[401],
    403: errors[403],
    404: errors[404],
    409: errors[409],
    413: { description: "Attachment exceeds the per-item byte limit" },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/disputes/{id}/raise",
  tags: ["Disputes"],
  summary: "Build dispute.raise",
  security: auth,
  request: { params: z.object({ id: z.string() }) },
  responses: { 200: json(unsignedTransaction, "Unsigned transaction"), 401: errors[401], 403: errors[403], 404: errors[404], 409: errors[409] },
});

registry.registerPath({
  method: "post",
  path: "/api/disputes/{id}/sync",
  tags: ["Disputes"],
  summary: "Verify and record the on-chain dispute id",
  security: auth,
  request: {
    params: z.object({ id: z.string() }),
    body: { content: { "application/json": { schema: disputeSyncSchema } } },
  },
  responses: {
    200: json(dispute, "The updated dispute"),
    401: errors[401],
    403: errors[403],
    404: errors[404],
    409: errors[409],
  },
});

registry.registerPath({
  method: "post",
  path: "/api/disputes/{id}/approve",
  tags: ["Disputes"],
  summary: "Build dispute.approve — one panel member's vote on a split (panel member only)",
  security: auth,
  request: {
    params: z.object({ id: z.string() }),
    body: { content: { "application/json": { schema: approveSchema } } },
  },
  responses: {
    200: json(unsignedTransaction, "Unsigned transaction"),
    400: errors[400],
    401: errors[401],
    403: errors[403],
    404: errors[404],
    409: errors[409],
    503: { description: "No arbitrator panel available — approval fails closed" },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/disputes/{id}/resolve",
  tags: ["Disputes"],
  summary: "Record a pending resolution intent and build dispute.arbitrate (arbitrator only)",
  description:
    "Validates the shares against the escrow's on-chain remaining balance and stores a pending resolution attempt. The dispute is not marked RESOLVED until POST /{id}/resolve/confirm verifies the transaction.",
  security: auth,
  request: {
    params: z.object({ id: z.string() }),
    body: { content: { "application/json": { schema: resolveSchema } } },
  },
  responses: {
    200: json(
      z.object({ xdr: z.string(), attempt: z.object({ id: z.string(), status: z.string() }).optional() }),
      "Unsigned transaction and the pending resolution attempt",
    ),
    400: errors[400],
    401: errors[401],
    403: errors[403],
    404: errors[404],
    409: errors[409],
    503: { description: "No arbitrator panel available (empty on-chain panel and no ARBITRATOR_ADDRESSES fallback) — resolution fails closed" },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/disputes/{id}/resolve/confirm",
  tags: ["Disputes"],
  summary: "Confirm a resolution transaction on-chain and mark the dispute RESOLVED (arbitrator only)",
  security: auth,
  request: {
    params: z.object({ id: z.string() }),
    body: { content: { "application/json": { schema: confirmResolutionSchema } } },
  },
  responses: {
    200: json(dispute, "The resolved dispute"),
    400: errors[400],
    401: errors[401],
    403: errors[403],
    404: errors[404],
    409: errors[409],
    503: { description: "Soroban RPC unavailable or arbitrator panel not configured" },
  },
});

// ---------------------------------------------------------------------------
// Reputation
// ---------------------------------------------------------------------------

registry.registerPath({
  method: "post",
  path: "/api/reputation",
  tags: ["Reputation"],
  summary: "Record a rating and build reputation.submit",
  security: auth,
  request: { body: { content: { "application/json": { schema: submitSchema } } } },
  responses: {
    201: json(z.object({ rating, xdr: z.string() }), "The rating row and its unsigned transaction"),
    400: errors[400],
    401: errors[401],
    404: errors[404],
  },
});

registry.registerPath({
  method: "get",
  path: "/api/reputation/{address}",
  tags: ["Reputation"],
  summary: "Get an address's weighted aggregate reputation",
  description:
    "Mirrors `reputation.get_aggregate`: each counted rating is weighted by its escrow's " +
    "total amount (normalized to the asset's configured decimals, so token precision does not matter), and each escrow counts once per rater. `totalScore` and " +
    "`weight` are the contract's u64 fields as decimal strings; `averageScore` is " +
    "`totalScore / weight` (0 when there are no counted ratings).",
  request: { params: z.object({ address: z.string() }) },
  responses: {
    200: json(
      z.object({
        address: z.string(),
        averageScore: z.number(),
        totalScore: z.string(),
        weight: z.string(),
        count: z.number().int(),
        totalRatings: z.number().int(),
      }),
      "The aggregate",
    ),
  },
});

registry.registerPath({
  method: "get",
  path: "/api/reputation/{address}/ratings",
  tags: ["Reputation"],
  summary: "List ratings received by address",
  request: { params: z.object({ address: z.string() }) },
  responses: {
    200: json(z.array(rating), "List of ratings"),
  },
});

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

registry.registerPath({
  method: "get",
  path: "/api/messages/unread",
  tags: ["Messages"],
  summary: "Unread message counts for the authenticated user",
  security: auth,
  responses: {
    200: json(
      z.object({
        total: z.number().int(),
        byJob: z.array(z.object({ jobId: z.string(), count: z.number().int() })),
      }),
      "Unread counts, total and per job",
    ),
    401: errors[401],
  },
});

registry.registerPath({
  method: "get",
  path: "/api/messages/{jobId}/stream",
  tags: ["Messages"],
  summary: "Stream real-time messages via Server-Sent Events (participants only)",
  security: auth,
  request: {
    params: z.object({ jobId: z.string() }),
    query: z.object({ token: z.string().optional() }),
  },
  responses: {
    200: { description: "Text event stream of chat messages" },
    401: errors[401],
    403: errors[403],
    404: errors[404],
  },
});

registry.registerPath({
  method: "get",
  path: "/api/messages/{jobId}",
  tags: ["Messages"],
  summary: "Read a job's conversation (participants only)",
  security: auth,
  request: { params: z.object({ jobId: z.string() }) },
  responses: {
    200: json(z.array(conversationMessage), "The conversation, oldest first"),
    401: errors[401],
    403: errors[403],
    404: errors[404],
  },
});

registry.registerPath({
  method: "post",
  path: "/api/messages/{jobId}",
  tags: ["Messages"],
  summary: "Send a message to the job's other participant",
  security: auth,
  request: {
    params: z.object({ jobId: z.string() }),
    body: { content: { "application/json": { schema: sendMessageSchema } } },
  },
  responses: {
    201: json(message, "The stored message"),
    400: errors[400],
    401: errors[401],
    403: errors[403],
    404: errors[404],
  },
});

registry.registerPath({
  method: "post",
  path: "/api/messages/{jobId}/read",
  tags: ["Messages"],
  summary: "Mark the other party's messages in this job as read",
  security: auth,
  request: { params: z.object({ jobId: z.string() }) },
  responses: {
    200: json(z.object({ markedRead: z.number().int() }), "How many messages were marked read"),
    401: errors[401],
    403: errors[403],
    404: errors[404],
  },
});

// ---------------------------------------------------------------------------
// Webhooks (issue #313)
// ---------------------------------------------------------------------------

registry.registerPath({
  method: "post",
  path: "/api/webhooks",
  tags: ["Webhooks"],
  summary: "Register a webhook subscription",
  request: {
    body: { content: { "application/json": { schema: createWebhookSchema } } },
  },
  responses: {
    201: json(webhookSubscription, "The registered webhook"),
    400: errors[400],
  },
});

registry.registerPath({
  method: "get",
  path: "/api/webhooks",
  tags: ["Webhooks"],
  summary: "List registered webhook subscriptions",
  responses: {
    200: json(z.array(webhookSubscription), "Webhook list"),
  },
});

registry.registerPath({
  method: "get",
  path: "/api/webhooks/{id}",
  tags: ["Webhooks"],
  summary: "Get single webhook subscription",
  request: {
    params: z.object({ id: z.string() }),
  },
  responses: {
    200: json(webhookSubscription, "The webhook subscription"),
    404: errors[404],
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/webhooks/{id}",
  tags: ["Webhooks"],
  summary: "Delete a webhook subscription",
  request: {
    params: z.object({ id: z.string() }),
  },
  responses: {
    200: json(z.object({ deleted: z.boolean(), id: z.string() }), "Deletion confirmation"),
    404: errors[404],
  },
});

// ---------------------------------------------------------------------------
// Telemetry (issue #560)
// ---------------------------------------------------------------------------

registry.registerPath({
  method: "post",
  path: "/api/telemetry/web-vitals",
  tags: ["Telemetry"],
  summary: "Record a sampled, privacy-safe browser Web Vital",
  request: {
    body: { content: { "application/json": { schema: webVitalSchema } } },
  },
  responses: {
    204: { description: "Vital accepted (no body)" },
    400: errors[400],
  },
});

registry.registerPath({
  method: "post",
  path: "/api/telemetry/api-timing",
  tags: ["Telemetry"],
  summary: "Record sampled browser-observed API request timing",
  request: {
    body: { content: { "application/json": { schema: apiTimingSchema } } },
  },
  responses: {
    204: { description: "Timing accepted (no body)" },
    400: errors[400],
  },
});

// ---------------------------------------------------------------------------
// Document
// ---------------------------------------------------------------------------

/**
 * The finished document. Built eagerly at import: it is a pure transformation
 * of the schemas above, so a schema zod-to-openapi cannot render fails loudly
 * at boot (and in CI) instead of when a user opens `/api/docs`.
 */
export const openApiDocument = new OpenApiGeneratorV3(registry.definitions).generateDocument({
  openapi: "3.0.3",
  info: {
    title: "Stellar Freelance Payment Platform API",
    version: "0.1.0",
    description:
      "Express + Prisma API for the decentralized freelance payment platform. " +
      "Mutating routes that touch the chain return an unsigned XDR for the client to " +
      "sign; the backend never holds keys. Auth is a JWT from POST /api/users/auth.",
  },
  servers: [{ url: "http://localhost:3000", description: "Local development" }],
  tags: [
    { name: "System", description: "Health and readiness" },
    { name: "Users", description: "Wallet auth (SEP-53) and profiles" },
    { name: "Jobs", description: "Off-chain job records mirroring on-chain escrow" },
    { name: "Escrow", description: "Build unsigned escrow contract transactions" },
    { name: "Disputes", description: "Raise, sync and arbitrate disputes" },
    { name: "Reputation", description: "On-chain ratings and aggregates" },
    { name: "Messages", description: "Job-scoped conversation between the two participants" },
    { name: "Webhooks", description: "Event delivery subscriptions for external integrations" },
    { name: "Telemetry", description: "Privacy-safe browser performance beacons" },
  ],
});

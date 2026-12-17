/**
 * schemas.ts
 *
 * Request schemas for the jobs API, extracted from the route file so the
 * validation rules are unit testable without a database, config or a running
 * server (see `__tests__/app.test.ts`).
 */

import { z } from "zod";
import { config } from "../config";
import { MAX_DELIVERABLE_DATA_URL_LENGTH, sanitizeDeliverable } from "./sanitizer";
import { JobStatus } from "@prisma/client";
import { isSkillTag, MAX_JOB_TAGS, SKILL_TAG_SLUGS } from "./tags";
import { isValidStellarAddress } from "./stellarAddress";

/**
 * Maximum lengths for free-text request fields. Without an upper bound, a
 * client could send multi-megabyte strings, bloating memory and the database.
 */
export const MAX_JOB_DESCRIPTION_LENGTH = 5000;
export const MAX_MILESTONE_DESCRIPTION_LENGTH = 1000;
export const MAX_COVER_LETTER_LENGTH = 3000;
export const MAX_DELIVERABLE_DESCRIPTION_LENGTH = 1000;

/**
 * Maximum number of decimals any configured asset may declare. Used as the
 * default upper bound when a schema is not bound to a specific asset.
 */
export const MAX_ASSET_DECIMALS = 18;

/** Maximum value of a signed 128-bit integer (Soroban `i128`). */
const MAX_I128 = (1n << 127n) - 1n;

/**
 * Strict decimal-string pattern: no sign, no scientific notation, no
 * whitespace, at least one digit before the decimal point and, if a decimal
 * point is present, at least one digit after it.
 */
const DECIMAL_STRING_PATTERN = /^\d+(\.\d+)?$/;

/**
 * Strict base-unit integer pattern: digits only, no sign, no decimal point.
 */
const BASE_UNIT_STRING_PATTERN = /^\d+$/;

/**
 * Parse a decimal string into exact base units for an asset with `decimals`
 * fractional digits. Returns `null` when the value is malformed, has more
 * fractional digits than the asset supports, or overflows `i128`.
 *
 * This never touches JS floating point: the integer and fractional parts are
 * handled as strings and combined with BigInt arithmetic.
 */
export function parseDecimalToBaseUnits(
  value: string,
  decimals: number,
): bigint | null {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_ASSET_DECIMALS) {
    return null;
  }
  if (!DECIMAL_STRING_PATTERN.test(value)) return null;

  const [wholePart, fracPart = ""] = value.split(".");
  if (fracPart.length > decimals) return null;

  const paddedFrac = fracPart.padEnd(decimals, "0");
  const combined = `${wholePart}${paddedFrac}`.replace(/^0+(?=\d)/, "");
  let baseUnits: bigint;
  try {
    baseUnits = BigInt(combined);
  } catch {
    return null;
  }
  if (baseUnits > MAX_I128) return null;
  return baseUnits;
}

/**
 * Parse a base-unit integer (as a string of digits or a safe integer) into a
 * BigInt, rejecting negatives, fractions and values above `i128`.
 */
export function parseBaseUnits(value: string | number): bigint | null {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    return BigInt(value);
  }
  if (!BASE_UNIT_STRING_PATTERN.test(value)) return null;
  let baseUnits: bigint;
  try {
    baseUnits = BigInt(value);
  } catch {
    return null;
  }
  if (baseUnits > MAX_I128) return null;
  return baseUnits;
}

/**
 * Build a strict monetary amount schema for an asset with `decimals`
 * fractional digits.
 *
 * Accepted forms:
 *  - a decimal string (e.g. `"12.5"`) with at most `decimals` fractional
 *    digits, or
 *  - a base-unit integer (string of digits, or a safe JS integer) that is
 *    already expressed in the asset's smallest unit.
 *
 * Rejected: negative/zero values (unless `allowZero`), scientific notation,
 * excess fractional precision, non-safe JS numbers and values above `i128`.
 */
export function createAmountSchema(options: {
  decimals: number;
  allowZero?: boolean;
  /** When true, only base-unit integers are accepted (no decimal strings). */
  baseUnitsOnly?: boolean;
}) {
  const { decimals, allowZero = false, baseUnitsOnly = false } = options;

  return z
    .union([z.string(), z.number()])
    .superRefine((value, ctx) => {
      if (typeof value === "number") {
        if (!Number.isSafeInteger(value)) {
          ctx.addIssue({
            code: "custom",
            message:
              "Amount must be a decimal string or a safe base-unit integer (no floating point)",
          });
          return;
        }
        if (value < 0 || (!allowZero && value === 0)) {
          ctx.addIssue({
            code: "custom",
            message: allowZero
              ? "Amount must not be negative"
              : "Amount must be greater than zero",
          });
          return;
        }
        const parsed = parseBaseUnits(value);
        if (parsed === null) {
          ctx.addIssue({
            code: "custom",
            message: "Amount exceeds the maximum supported value",
          });
        }
        return;
      }

      // String input.
      if (/[eE]/.test(value)) {
        ctx.addIssue({
          code: "custom",
          message: "Amount must not use scientific notation",
        });
        return;
      }

      const isBaseUnits = BASE_UNIT_STRING_PATTERN.test(value);
      const isDecimal = DECIMAL_STRING_PATTERN.test(value);
      if (!isBaseUnits && !isDecimal) {
        ctx.addIssue({
          code: "custom",
          message: "Amount must be a positive decimal number",
        });
        return;
      }

      if (baseUnitsOnly && !isBaseUnits) {
        ctx.addIssue({
          code: "custom",
          message: "Amount must be an integer number of base units",
        });
        return;
      }

      // A string without a decimal point is ambiguous: treat it as a decimal
      // amount in whole units unless `baseUnitsOnly` is set. Base-unit strings
      // are accepted via the numeric branch above when they are safe integers.
      const parsed = isDecimal
        ? parseDecimalToBaseUnits(value, decimals)
        : parseBaseUnits(value);

      if (parsed === null) {
        if (isDecimal && value.includes(".")) {
          const frac = value.split(".")[1] ?? "";
          if (frac.length > decimals) {
            ctx.addIssue({
              code: "custom",
              message: `Amount supports at most ${decimals} decimal places`,
            });
            return;
          }
        }
        ctx.addIssue({
          code: "custom",
          message: "Amount exceeds the maximum supported value",
        });
        return;
      }

      if (parsed === 0n && !allowZero) {
        ctx.addIssue({
          code: "custom",
          message: "Amount must be greater than zero",
        });
      }
    })
    .transform((value) => value);
}

/**
 * Default amount schema used by asset-neutral endpoints (e.g. proposals).
 * Accepts decimal strings with up to `MAX_ASSET_DECIMALS` fractional digits or
 * safe base-unit integers; never accepts lossy floating-point numbers.
 */
export const amountSchema = createAmountSchema({ decimals: MAX_ASSET_DECIMALS });

/**
 * Milestone deadline validation, aligned with the contract/backend rules:
 * an ISO-8601 datetime string that is strictly in the future.
 */
export const milestoneDeadlineSchema = z
  .string()
  .datetime({ offset: true })
  .refine(
    (value) => {
      const time = Date.parse(value);
      return Number.isFinite(time) && time > Date.now();
    },
    { message: "Deadline must be a valid future datetime" },
  );

export const milestoneSchema = z.object({
  description: z.string().max(MAX_MILESTONE_DESCRIPTION_LENGTH).optional(),
  amount: amountSchema,
  deadline: milestoneDeadlineSchema.optional(),
});

/**
 * Editable milestone payload for `PUT /api/escrow/:escrowId/milestones`.
 *
 * Amounts are strict decimal strings or base-unit integers validated against
 * the job asset's configured decimals (see `createAmountSchema`). The signed
 * transaction hash is required so the route can confirm the on-chain
 * `update_milestones` result before activating DB changes.
 */
export const editableMilestoneSchema = z.object({
  description: z.string().max(MAX_MILESTONE_DESCRIPTION_LENGTH).optional(),
  amount: amountSchema,
  deadline: milestoneDeadlineSchema.optional(),
});

export const updateMilestonesSchema = z.object({
  milestones: z.array(editableMilestoneSchema).min(1),
  /** Signed transaction hash of the on-chain `update_milestones` call. */
  txHash: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, "txHash must be a 64-character hex string"),
});

/**
 * Partial release payload: amount is a strict decimal string or base-unit
 * integer validated against the job asset's configured decimals.
 */
export const releasePartialSchema = z.object({
  amount: amountSchema,
  txHash: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, "txHash must be a 64-character hex string")
    .optional(),
});

/**
 * A job's skill tags: curated slugs from `lib/tags.ts`, de-duplicated and
 * capped. Defaults to none, so existing clients keep working unchanged.
 */
export const jobTagsSchema = z
  .array(
    z
      .string()
      .refine(isSkillTag, `Tags must be one of: ${SKILL_TAG_SLUGS.join(", ")}`),
  )
  .max(MAX_JOB_TAGS)
  .default([])
  .transform((tags) => [...new Set(tags)]);

export const createJobSchema = z.object({
  title: z.string().min(3).max(120),
  description: z.string().min(10).max(MAX_JOB_DESCRIPTION_LENGTH),
  milestones: z.array(milestoneSchema).min(1),
  expiresAt: z.string().datetime().optional(),
  /**
   * Asset symbol the job pays in; must be in the registry. Defaults to the
   * deployment's configured DEFAULT_ASSET (USDC unless explicitly overridden).
   */
  asset: z.string().default(config.DEFAULT_ASSET),
  /** Curated skill tags describing the work (issue #70). */
  tags: jobTagsSchema,
});

export const assignJobSchema = z.object({
  freelancerAddress: z
    .string()
    .refine(isValidStellarAddress, "Invalid Stellar address"),
});

/** Default page size for `GET /api/jobs` when `limit` is omitted. */
export const DEFAULT_PAGE_SIZE = 20;

/** Upper bound on `limit`, so one request cannot ask for the whole table. */
export const MAX_PAGE_SIZE = 100;

/**
 * Query string for `GET /api/jobs`.
 *
 * Every value arrives as a string (or an array of strings), so `page` and
 * `limit` are coerced to positive integers and `status` is checked against the
 * Prisma enum. Without this, `Number("abc")` became `NaN` in `skip`/`take`
 * (Prisma rejects it, surfacing a 500), an unknown status threw inside Prisma
 * (again a 500), and `limit` was unbounded. A bad value is now a 400.
 *
 * `status` uses `nativeEnum` rather than a hand-copied list so it cannot drift
 * from `JobStatus` in `schema.prisma`.
 */
export const listJobsQuerySchema = z.object({
  status: z.nativeEnum(JobStatus).optional(),
  client: z.string().optional(),
  freelancer: z.string().optional(),
  tag: z.string().optional(),
  isVerified: z.preprocess((val) => (val === "true" ? true : val === "false" ? false : val), z.boolean()).optional(),
  /** Filter by payment asset, e.g. XLM or USDC (issue #265) */
  asset: z.string().trim().min(1).max(20).optional(),
  /** Date range filters (issue #265) */
  createdAfter: z.string().trim().min(1).optional(),
  createdBefore: z.string().trim().min(1).optional(),
  /** Keyword search across title + description (issue #62). */
  q: z.string().trim().min(1).max(200).optional(),
  /** Ordering; the default is newest-first (issue #62). */
  sort: z.enum(["newest", "oldest", "amount_desc", "amount_asc"]).optional(),
  /** Field-based sorting (issue #265) */
  sortBy: z.enum(["createdAt", "totalAmount", "title", "updatedAt"]).optional(),
  sortOrder: z.enum(["asc", "desc"]).optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
});

export const jobsQuerySchema = listJobsQuerySchema;

export const transactionHistoryQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
});

export const createProposalSchema = z.object({
  coverLetter: z.string().min(5).max(MAX_COVER_LETTER_LENGTH).optional(),
  proposedRate: amountSchema.optional(),
});

/**
 * Build a job-creation schema bound to a specific asset's decimals so that
 * milestone amounts are validated against the canonical asset metadata.
 */
export function createJobSchemaForAsset(decimals: number) {
  const assetAmountSchema = createAmountSchema({ decimals });
  return createJobSchema.extend({
    milestones: z
      .array(
        milestoneSchema.extend({
          amount: assetAmountSchema,
        }),
      )
      .min(1),
  });
}

export const deliverableUploadSchema = z.object({
  fileName: z.string().min(1).max(255),
  fileUrl: z.string().max(MAX_DELIVERABLE_DATA_URL_LENGTH),
  fileSize: z.number().int().positive().optional(),
  fileType: z.string().max(100).optional(),
  description: z.string().max(MAX_DELIVERABLE_DESCRIPTION_LENGTH).optional(),
});

export const createDeliverableSchema = deliverableUploadSchema.transform((value, ctx) => {
  const attachment = sanitizeDeliverable(value);
  if (attachment) return attachment;
  ctx.addIssue({
    code: "custom",
    path: ["fileUrl"],
    message: "Attach a valid PDF, PNG, JPEG or ZIP file with matching metadata",
  });
  return z.NEVER;
});

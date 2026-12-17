/**
 * adminArchive.ts
 *
 * Authorized read/restore/trigger API for soft-archived jobs (issue #553).
 * Mounted at /api/admin/archive and protected by requireAuth + the same
 * INDEXER_ADMIN_ADDRESSES allowlist used by admin indexer routes.
 */

import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { prisma } from "../db";
import { config } from "../config";
import { isListed, parseList } from "../lib/access";
import { requireAuth } from "../middleware/auth";
import { AppError } from "../middleware/errorHandler";
import { validate } from "../middleware/validate";
import {
  archiveHistoricalJobs,
  getArchivedJob,
  listArchivedJobs,
  restoreArchivedJob,
} from "../lib/archiver";

export const adminArchiveRouter = Router();

const requireArchiveAdmin: RequestHandler = (_req, res, next) => {
  const admins = parseList(config.INDEXER_ADMIN_ADDRESSES);
  if (admins.length === 0) {
    return next(new AppError(503, "Archive administration is unavailable: no admins configured"));
  }
  if (!isListed(res.locals.stellarAddress, admins)) {
    return next(new AppError(403, "Only a configured admin can access archive administration"));
  }
  next();
};

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
  status: z.string().min(1).optional(),
  clientId: z.string().min(1).optional(),
  freelancerId: z.string().min(1).optional(),
});

adminArchiveRouter.get("/", requireAuth, requireArchiveAdmin, async (req, res, next) => {
  try {
    const parsed = listQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw new AppError(400, parsed.error.issues.map((issue) => issue.message).join(", "));
    }
    res.json(await listArchivedJobs(parsed.data, prisma));
  } catch (err) {
    next(err);
  }
});

const runSchema = z.object({
  retentionDays: z.coerce.number().int().positive().optional(),
  batchSize: z.coerce.number().int().positive().max(500).optional(),
  maxBatches: z.coerce.number().int().positive().max(100).optional(),
  dryRun: z.boolean().optional(),
});

// POST /api/admin/archive/run — trigger a bounded archive pass (dry-run supported).
adminArchiveRouter.post(
  "/run",
  requireAuth,
  requireArchiveAdmin,
  validate(runSchema),
  async (req, res, next) => {
    try {
      const body = req.body as z.infer<typeof runSchema>;
      const result = await archiveHistoricalJobs(
        {
          retentionDays: body.retentionDays,
          batchSize: body.batchSize,
          maxBatches: body.maxBatches,
          dryRun: body.dryRun ?? false,
        },
        prisma,
      );
      res.json(result);
    } catch (err) {
      next(err);
    }
  },
);

adminArchiveRouter.get("/:id", requireAuth, requireArchiveAdmin, async (req, res, next) => {
  try {
    const archived = await getArchivedJob(req.params.id, prisma);
    if (!archived) {
      throw new AppError(404, "Archived job not found");
    }
    res.json(archived);
  } catch (err) {
    next(err);
  }
});

adminArchiveRouter.post(
  "/:id/restore",
  requireAuth,
  requireArchiveAdmin,
  async (req, res, next) => {
    try {
      const result = await restoreArchivedJob(req.params.id, {}, prisma);
      if (!result.restored) {
        throw new AppError(
          result.reason === "missing-job-row" ? 409 : 404,
          result.reason === "missing-job-row"
            ? "Archived job has no live job row to restore"
            : "Archived job not found",
        );
      }
      res.json(result);
    } catch (err) {
      next(err);
    }
  },
);

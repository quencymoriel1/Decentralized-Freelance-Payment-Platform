import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { SignJWT } from "jose";

const h = vi.hoisted(() => ({
  secret: "test-admin-archive-secret-at-least-32-characters",
  admin: "GADMIN",
  userFindUnique: vi.fn(),
  listArchivedJobs: vi.fn(),
  getArchivedJob: vi.fn(),
  restoreArchivedJob: vi.fn(),
  archiveHistoricalJobs: vi.fn(),
}));

vi.mock("../config", () => ({
  config: {
    JWT_SECRET: h.secret,
    INDEXER_ADMIN_ADDRESSES: h.admin,
  },
}));

vi.mock("../db", () => ({
  prisma: {
    // `requireAuth` loads the caller's current session before the admin guard.
    user: { findUnique: h.userFindUnique },
  },
}));

vi.mock("../lib/archiver", () => ({
  listArchivedJobs: h.listArchivedJobs,
  getArchivedJob: h.getArchivedJob,
  restoreArchivedJob: h.restoreArchivedJob,
  archiveHistoricalJobs: h.archiveHistoricalJobs,
}));

let baseUrl: string;
let server: Server;

beforeAll(async () => {
  const { adminArchiveRouter } = await import("../routes/adminArchive");
  const { errorHandler } = await import("../middleware/errorHandler");
  const app = express();
  app.use(express.json());
  app.use("/api/admin/archive", adminArchiveRouter);
  app.use(errorHandler);

  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port assigned");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

beforeEach(() => {
  h.userFindUnique.mockReset();
  h.listArchivedJobs.mockReset();
  h.getArchivedJob.mockReset();
  h.restoreArchivedJob.mockReset();
  h.archiveHistoricalJobs.mockReset();
  h.userFindUnique.mockResolvedValue({ id: "auth_user", sessions: [] });
});

async function tokenFor(address: string): Promise<string> {
  return new SignJWT({ sub: address })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(h.secret));
}

async function request(
  method: "GET" | "POST",
  path: string,
  address?: string,
  body?: unknown,
): Promise<{ status: number; body: { jobs?: unknown[] } & Record<string, unknown> }> {
  const headers: Record<string, string> = {};
  if (address) headers.Authorization = `Bearer ${await tokenFor(address)}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${baseUrl}/api/admin/archive${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as { jobs?: unknown[] } & Record<string, unknown> };
}

describe("admin archive routes", () => {
  it("rejects unauthenticated callers with 401", async () => {
    const res = await request("GET", "/");
    expect(res.status).toBe(401);
    expect(h.listArchivedJobs).not.toHaveBeenCalled();
  });

  it("rejects authenticated non-admins with 403", async () => {
    const res = await request("GET", "/", "GNOTADMIN");
    expect(res.status).toBe(403);
    expect(h.listArchivedJobs).not.toHaveBeenCalled();
  });

  it("lists archived jobs for an admin", async () => {
    h.listArchivedJobs.mockResolvedValue({
      jobs: [{ originalJobId: "job_1" }],
      total: 1,
      limit: 50,
      offset: 0,
    });

    const res = await request("GET", "/?status=COMPLETED&limit=10", h.admin);

    expect(res.status).toBe(200);
    expect(res.body.jobs).toHaveLength(1);
    expect(h.listArchivedJobs).toHaveBeenCalledWith(
      expect.objectContaining({ status: "COMPLETED", limit: 10 }),
      expect.anything(),
    );
  });

  it("returns 404 when the archived job does not exist", async () => {
    h.getArchivedJob.mockResolvedValue(null);

    const res = await request("GET", "/missing", h.admin);

    expect(res.status).toBe(404);
  });

  it("returns 409 when restoring an archive whose live job row is missing", async () => {
    h.restoreArchivedJob.mockResolvedValue({ restored: false, reason: "missing-job-row" });

    const res = await request("POST", "/job_1/restore", h.admin, {});

    expect(res.status).toBe(409);
  });

  it("runs a bounded dry-run archive pass for an admin", async () => {
    h.archiveHistoricalJobs.mockResolvedValue({
      scanned: 0,
      archived: 0,
      skipped: 0,
      dryRun: true,
    });

    const res = await request("POST", "/run", h.admin, { dryRun: true, batchSize: 25 });

    expect(res.status).toBe(200);
    expect(h.archiveHistoricalJobs).toHaveBeenCalledWith(
      expect.objectContaining({ dryRun: true, batchSize: 25 }),
      expect.anything(),
    );
  });
});

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PrismaClient } from "@prisma/client";
import {
  archiveHistoricalJobs,
  decryptArchiveSnapshot,
  encryptArchiveSnapshot,
  exportArchivedJob,
  getArchivedJob,
  listArchivedJobs,
  parseArchiveEncryptionKey,
  restoreArchivedJob,
  startArchiveJob,
  writeEncryptedArchiveExport,
} from "../lib/archiver";

interface FakeJob {
  id: string;
  escrowId: bigint | null;
  clientId: string;
  freelancerId: string | null;
  title: string;
  description: string;
  asset: string;
  totalAmount: { toString: () => string };
  status: string;
  isVerified: boolean;
  tags: string[];
  createdAt: Date;
  updatedAt: Date;
  archivedAt: Date | null;
  milestones: Array<Record<string, any>>;
  messages: Array<Record<string, any>>;
  proposals: Array<Record<string, any>>;
  disputes: Array<Record<string, any>>;
  ratings: Array<Record<string, any>>;
  savedBy: Array<Record<string, any>>;
}

interface FakeArchive {
  id: string;
  originalId: string;
  escrowId: bigint | null;
  clientId: string;
  freelancerId: string | null;
  title: string;
  description: string;
  asset: string;
  totalAmount: { toString: () => string } | null;
  status: string;
  isVerified: boolean;
  tags: string[];
  jobCreatedAt: Date;
  jobUpdatedAt: Date;
  archivedAt: Date;
  archiveData: unknown;
}

function daysBefore(date: Date, days: number): Date {
  return new Date(date.getTime() - days * 24 * 60 * 60 * 1000);
}

const NOW = new Date("2026-06-01T00:00:00.000Z");

function makeJob(id: string, overrides: Partial<FakeJob> = {}): FakeJob {
  const old = daysBefore(NOW, 400);
  return {
    id,
    escrowId: 100n,
    clientId: "client_1",
    freelancerId: "fl_1",
    title: "Completed Project",
    description: "Sample Description",
    asset: "XLM",
    totalAmount: { toString: () => "500" },
    status: "COMPLETED",
    isVerified: true,
    tags: ["stellar", "escrow"],
    createdAt: old,
    updatedAt: old,
    archivedAt: null,
    milestones: [
      {
        id: `m_${id}`,
        jobId: id,
        index: 0,
        amount: { toString: () => "500" },
        releasedAmount: { toString: () => "500" },
        status: "RELEASED",
        deliverables: [
          {
            id: `d_${id}`,
            milestoneId: `m_${id}`,
            fileName: "final.zip",
            fileUrl: "https://private.example.com/signed-secret",
            description: "archive",
          },
        ],
      },
    ],
    messages: [
      {
        id: `msg_${id}`,
        jobId: id,
        senderId: "client_1",
        body: "My private email is alice@example.com",
        createdAt: old,
      },
    ],
    proposals: [
      {
        id: `prop_${id}`,
        jobId: id,
        freelancerId: "fl_1",
        status: "ACCEPTED",
        proposedRate: { toString: () => "500" },
        coverLetter: "I live at 123 Secret Street",
        createdAt: old,
        updatedAt: old,
      },
    ],
    disputes: [],
    ratings: [
      {
        id: `rate_${id}`,
        jobId: id,
        raterId: "client_1",
        rateeId: "fl_1",
        score: 5,
        comment: "Private feedback comment",
        createdAt: old,
      },
    ],
    savedBy: [],
    ...overrides,
  };
}

function makePrisma(jobs: FakeJob[] = [], options: {
  failTransactions?: number;
  onArchive?: (job: FakeJob) => void;
} = {}) {
  const archives = new Map<string, FakeArchive>();
  let failureBudget = options.failTransactions ?? 0;

  const prisma: any = {
    job: {
      findMany: vi.fn(async (args: any) => {
        const statuses: string[] = args.where?.status?.in ?? [];
        const cutoff: Date | undefined = args.where?.updatedAt?.lte;
        return jobs
          .filter((job) => {
            if (args.where?.archivedAt === null && job.archivedAt !== null) return false;
            if (statuses.length > 0 && !statuses.includes(job.status)) return false;
            if (cutoff && job.updatedAt > cutoff) return false;
            return true;
          })
          .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())
          .slice(0, args.take ?? 50);
      }),
      updateMany: vi.fn(async (args: any) => {
        const job = jobs.find((entry) => entry.id === args.where.id);
        if (!job) return { count: 0 };
        if (args.where.archivedAt === null && job.archivedAt !== null) return { count: 0 };
        Object.assign(job, args.data);
        return { count: 1 };
      }),
      findUnique: vi.fn(async (args: any) => {
        const job = jobs.find(
          (entry) =>
            (args.where.id && entry.id === args.where.id) ||
            (args.where.escrowId !== undefined && entry.escrowId === args.where.escrowId),
        );
        return job ?? null;
      }),
      delete: vi.fn(),
      deleteMany: vi.fn(),
    },
    archivedJob: {
      upsert: vi.fn(async (args: any) => {
        const existing = archives.get(args.where.originalId);
        const row = existing
          ? { ...existing, ...args.update }
          : { id: `archive_${args.create.originalId}`, ...args.create };
        archives.set(args.where.originalId, row);
        if (options.onArchive) {
          const job = jobs.find((entry) => entry.id === args.where.originalId);
          if (job) options.onArchive(job);
        }
        return row;
      }),
      findUnique: vi.fn(async (args: any) => archives.get(args.where.originalId) ?? null),
      findMany: vi.fn(async (args: any) => {
        const rows = [...archives.values()];
        const skip = args.skip ?? 0;
        const take = args.take ?? 50;
        return rows.slice(skip, skip + take);
      }),
      count: vi.fn(async () => archives.size),
      delete: vi.fn(async (args: any) => {
        const row = archives.get(args.where.originalId);
        archives.delete(args.where.originalId);
        return row;
      }),
    },
    chainEvent: {
      findMany: vi.fn(async () => [
        {
          id: "evt_1",
          escrowId: 100n,
          action: "funded",
          amount: { toString: () => "500" },
          asset: "XLM",
          txHash: "tx_1",
          ledger: 42,
          createdAt: NOW,
        },
      ]),
    },
    milestone: { deleteMany: vi.fn() },
    deliverable: { deleteMany: vi.fn() },
    message: { deleteMany: vi.fn() },
    proposal: { deleteMany: vi.fn() },
    dispute: { deleteMany: vi.fn() },
    rating: { deleteMany: vi.fn() },
    savedJob: { deleteMany: vi.fn() },
    notification: { deleteMany: vi.fn() },
    $transaction: vi.fn(async (callback: (tx: any) => unknown) => {
      if (failureBudget > 0) {
        failureBudget -= 1;
        const err = new Error("deadlock detected");
        (err as any).code = "P2034";
        throw err;
      }
      return callback(prisma);
    }),
  };
  return { prisma: prisma as any, archives, jobs };
}

const HEX_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

describe("archiveHistoricalJobs (#272, #553)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("performs a dry-run without writing, archiving or hard-deleting rows", async () => {
    const { prisma } = makePrisma([makeJob("job_1"), makeJob("job_2")]);

    const result = await archiveHistoricalJobs(
      { retentionDays: 365, dryRun: true, now: NOW },
      prisma,
    );

    expect(result.dryRun).toBe(true);
    expect(result.eligibleCount).toBe(2);
    expect(result.archivedCount).toBe(0);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.job.updateMany).not.toHaveBeenCalled();
    expect(prisma.archivedJob.upsert).not.toHaveBeenCalled();
    expect(prisma.job.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: { in: ["COMPLETED", "REFUNDED"] },
          updatedAt: { lte: result.cutoffDate },
          archivedAt: null,
        },
      }),
    );
  });

  it("soft-archives terminal jobs, keeps ratings and relations, and never hard-deletes", async () => {
    const job = makeJob("job_1");
    const { prisma, archives, jobs } = makePrisma([job]);
    const ratingsBefore = job.ratings.map((rating) => ({ ...rating }));

    const result = await archiveHistoricalJobs(
      { retentionDays: 365, dryRun: false, now: NOW },
      prisma,
    );

    expect(result.eligibleCount).toBe(1);
    expect(result.archivedCount).toBe(1);
    expect(result.errorCount).toBe(0);

    // The job row and its relational graph stay in place; only archivedAt is set.
    expect(jobs[0].archivedAt).toEqual(NOW);
    expect(jobs[0].ratings).toEqual(ratingsBefore);
    expect(jobs[0].messages).toHaveLength(1);
    expect(jobs[0].milestones).toHaveLength(1);
    expect(prisma.job.delete).not.toHaveBeenCalled();
    expect(prisma.rating.deleteMany).not.toHaveBeenCalled();
    expect(prisma.job.deleteMany).not.toHaveBeenCalled();
    expect(prisma.milestone.deleteMany).not.toHaveBeenCalled();

    expect(archives.size).toBe(1);
    expect(prisma.archivedJob.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { originalId: "job_1" },
        create: expect.objectContaining({
          originalId: "job_1",
          status: "COMPLETED",
          title: "Completed Project",
        }),
      }),
    );
  });

  it("stores a PII-minimized snapshot with financial, rating and audit data retained", async () => {
    const { prisma, archives } = makePrisma([makeJob("job_1")]);

    await archiveHistoricalJobs({ now: NOW }, prisma);

    const snapshot = JSON.parse(JSON.stringify(archives.get("job_1")?.archiveData));
    expect(snapshot.piiMinimized).toBe(true);
    expect(snapshot.schemaVersion).toBe(2);
    // Audit / financial / reputation integrity fields are retained.
    expect(snapshot.job.totalAmount).toBe("500");
    expect(snapshot.milestones[0].amount).toBe("500");
    expect(snapshot.ratings[0].score).toBe(5);
    expect(snapshot.ratings[0].raterId).toBe("client_1");
    expect(snapshot.ratings[0].rateeId).toBe("fl_1");
    expect(snapshot.chainEvents[0].txHash).toBe("tx_1");
    expect(snapshot.schemaVersion).toBe(2);
    // Free-text PII and signed attachment URLs are redacted or omitted.
    expect(snapshot.messages[0].body).toBe("[redacted]");
    expect(snapshot.proposals[0].coverLetter).toBe("[redacted]");
    expect(snapshot.ratings[0].comment).toBe("[redacted]");
    expect(snapshot.milestones[0].deliverables[0].fileName).toBe("final.zip");
    expect(snapshot.milestones[0].deliverables[0].fileUrl).toBeUndefined();
    expect(JSON.stringify(snapshot)).not.toContain("alice@example.com");
    expect(JSON.stringify(snapshot)).not.toContain("123 Secret Street");
    expect(JSON.stringify(snapshot)).not.toContain("signed-secret");
  });

  it("is idempotent: already archived jobs are skipped on a second run", async () => {
    const { prisma, archives } = makePrisma([makeJob("job_1")]);

    const first = await archiveHistoricalJobs({ now: NOW }, prisma);
    const second = await archiveHistoricalJobs({ now: NOW }, prisma);

    expect(first.archivedCount).toBe(1);
    expect(second.eligibleCount).toBe(0);
    expect(second.archivedCount).toBe(0);
    expect(archives.size).toBe(1);
    expect(prisma.archivedJob.upsert).toHaveBeenCalledTimes(1);
  });

  it("skips a job claimed concurrently without overwriting its archive", async () => {
    const job = makeJob("job_1");
    const { prisma } = makePrisma([job]);
    // Simulate another worker claiming the row between findMany and updateMany.
    prisma.job.updateMany.mockResolvedValueOnce({ count: 0 });

    const result = await archiveHistoricalJobs({ now: NOW }, prisma);

    expect(result.eligibleCount).toBe(1);
    expect(result.archivedCount).toBe(0);
    expect(result.skippedCount).toBe(1);
    expect(prisma.archivedJob.upsert).not.toHaveBeenCalled();
  });

  it("retries serialization/deadlock failures and still archives atomically", async () => {
    const { prisma, archives } = makePrisma([makeJob("job_retry")], {
      failTransactions: 1,
    });

    const result = await archiveHistoricalJobs({ now: NOW }, prisma);

    expect(result.archivedCount).toBe(1);
    expect(result.errorCount).toBe(0);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(archives.has("job_retry")).toBe(true);
  });

  it("records a per-job error and continues the batch when a job fails", async () => {
    const { prisma } = makePrisma([
      makeJob("job_fail"),
      makeJob("job_ok", {
        updatedAt: daysBefore(NOW, 401),
      }),
    ]);
    prisma.$transaction.mockImplementationOnce(async () => {
      throw new Error("Database deadlock");
    });

    const result = await archiveHistoricalJobs({ now: NOW }, prisma);

    expect(result.eligibleCount).toBe(2);
    expect(result.archivedCount).toBe(1);
    expect(result.errorCount).toBe(1);
    expect(result.errors[0]).toEqual({ jobId: "job_ok", error: "Database deadlock" });
  });
});

describe("encrypted archive exports (#553)", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "archive-export-"));
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it("writes an AES-256-GCM encrypted file asynchronously with mode 0600", async () => {
    const { prisma } = makePrisma([makeJob("job_disk")]);
    const snapshot = {
      job: { id: "job_1" },
      messages: [{ body: "alice@example.com" }],
    };

    const filePath = await writeEncryptedArchiveExport(tempDir, "job_1", snapshot, HEX_KEY);
    const stat = await fsp.stat(filePath);
    const raw = await fsp.readFile(filePath, "utf8");

    expect(filePath.endsWith(".json.enc")).toBe(true);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(raw).not.toContain("alice@example.com");
    expect(raw).not.toContain("job_1");
    const envelope = JSON.parse(raw);
    expect(envelope.alg).toBe("aes-256-gcm");
    expect(envelope.data).toBeTruthy();
    const key = parseArchiveEncryptionKey(HEX_KEY);
    expect(decryptArchiveSnapshot(raw, key)).toEqual(snapshot);
    // Archive not used by this test; keep the mock referenced.
    void prisma;
  });

  it("rejects exportDir without a valid encryption key before touching the database", async () => {
    const { prisma } = makePrisma([makeJob("job_1")]);

    await expect(
      archiveHistoricalJobs({ exportDir: tempDir, encryptionKey: "too-short", now: NOW }, prisma),
    ).rejects.toThrow(/ARCHIVE_ENCRYPTION_KEY/);
    expect(prisma.job.findMany).not.toHaveBeenCalled();
  });

  it("exports eligible jobs as encrypted files during archival", async () => {
    const { prisma } = makePrisma([makeJob("job_disk")]);

    const result = await archiveHistoricalJobs(
      { exportDir: tempDir, encryptionKey: HEX_KEY, now: NOW },
      prisma,
    );

    expect(result.archivedCount).toBe(1);
    expect(result.exportedCount).toBe(1);
    const files = await fsp.readdir(tempDir);
    expect(files).toEqual(["job-job_disk.json.enc"]);
    const raw = await fsp.readFile(path.join(tempDir, files[0]), "utf8");
    const key = parseArchiveEncryptionKey(HEX_KEY);
    const decoded = decryptArchiveSnapshot(raw, key) as Record<string, any>;
    expect(decoded.job.id).toBe("job_disk");
    expect(decoded.messages[0].body).toBe("[redacted]");
  });

  it("validates key formats and round-trips encryption", () => {
    expect(parseArchiveEncryptionKey(HEX_KEY).length).toBe(32);
    const base64 = Buffer.alloc(32, 7).toString("base64");
    expect(parseArchiveEncryptionKey(base64).length).toBe(32);
    expect(() => parseArchiveEncryptionKey("")).toThrow(/ARCHIVE_ENCRYPTION_KEY/);
    expect(() => parseArchiveEncryptionKey("abc")).toThrow(/ARCHIVE_ENCRYPTION_KEY/);

    const key = parseArchiveEncryptionKey(HEX_KEY);
    const snapshot = { hello: "world" };
    const envelope = encryptArchiveSnapshot(snapshot, key);
    expect(envelope).not.toContain("world");
    expect(decryptArchiveSnapshot(envelope, key)).toEqual(snapshot);
    expect(() => decryptArchiveSnapshot(envelope, Buffer.alloc(32, 1))).toThrow();
  });
});

describe("archive read / restore round-trip (#553)", () => {
  it("lists archived jobs with metadata and retrieves the snapshot", async () => {
    const { prisma } = makePrisma([makeJob("job_1")]);
    await archiveHistoricalJobs({ now: NOW }, prisma);

    const listed = await listArchivedJobs({ limit: 10 }, prisma);
    expect(listed.total).toBe(1);
    expect(listed.data[0]).toMatchObject({
      originalId: "job_1",
      status: "COMPLETED",
      totalAmount: "500",
    });
    expect((listed.data[0] as any).archiveData).toBeUndefined();

    const archived = await getArchivedJob("job_1", prisma);
    expect(archived?.originalId).toBe("job_1");
    expect((archived?.archiveData as any).schemaVersion).toBe(2);
    expect(await getArchivedJob("missing", prisma)).toBeNull();
  });

  it("restores an archived job and removes its archive row", async () => {
    const { prisma, jobs, archives } = makePrisma([makeJob("job_1")]);
    await archiveHistoricalJobs({ now: NOW }, prisma);
    expect(jobs[0].archivedAt).toEqual(NOW);

    const restored = await restoreArchivedJob("job_1", {}, prisma);

    expect(restored).toEqual({ restored: true, jobId: "job_1" });
    expect(jobs[0].archivedAt).toBeNull();
    expect(jobs[0].ratings).toHaveLength(1);
    expect(archives.size).toBe(0);
    // Restoring again is a harmless no-op, not an error.
    await expect(restoreArchivedJob("job_1", {}, prisma)).resolves.toEqual({
      restored: false,
      jobId: "job_1",
      reason: "not-archived",
    });
  });

  it("reports a missing live job row instead of deleting the archive", async () => {
    const { prisma, jobs, archives } = makePrisma([makeJob("job_1")]);
    await archiveHistoricalJobs({ now: NOW }, prisma);
    jobs.splice(0, 1);

    const result = await restoreArchivedJob("job_1", {}, prisma);

    expect(result).toEqual({
      restored: false,
      jobId: "job_1",
      reason: "missing-job-row",
    });
    expect(archives.size).toBe(1);
  });

  it("exports one archived snapshot encrypted to a file", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "archive-single-"));
    try {
      const { prisma } = makePrisma([makeJob("job_1")]);
      await archiveHistoricalJobs({ now: NOW }, prisma);

      const filePath = await exportArchivedJob("job_1", tempDir, HEX_KEY, prisma);
      const raw = await fsp.readFile(filePath, "utf8");
      const decoded = decryptArchiveSnapshot(
        raw,
        parseArchiveEncryptionKey(HEX_KEY),
      ) as Record<string, any>;
      expect(decoded.job.id).toBe("job_1");
      await expect(exportArchivedJob("missing", tempDir, HEX_KEY, prisma)).rejects.toThrow(
        /not found/i,
      );
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("startArchiveJob scheduler (#553)", () => {
  it("is disabled when the interval is 0 but runOnce still works", async () => {
    const { prisma } = makePrisma([makeJob("job_1")]);
    const log = vi.fn();
    const job = startArchiveJob({
      intervalMs: 0,
      client: prisma,
      now: NOW,
      log,
    });

    expect(prisma.job.findMany).not.toHaveBeenCalled();
    const result = await job.runOnce();
    expect(result?.archivedCount).toBe(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("archived=1"));
    job.stop();
  });

  it("skips a run on a non-leader replica", async () => {
    const { prisma } = makePrisma([makeJob("job_1")]);
    const job = startArchiveJob({
      intervalMs: 0,
      client: prisma,
      isLeader: () => false,
      log: () => undefined,
    });

    await expect(job.runOnce()).resolves.toBeNull();
    expect(prisma.job.findMany).not.toHaveBeenCalled();
  });

  it("logs instead of throwing when the run fails", async () => {
    const { prisma } = makePrisma();
    prisma.job.findMany.mockRejectedValue(new Error("db down"));
    const errorLog = vi.fn();
    const job = startArchiveJob({
      intervalMs: 0,
      client: prisma,
      errorLog,
    });

    await expect(job.runOnce()).resolves.toBeNull();
    expect(errorLog).toHaveBeenCalledWith(
      "[archive] scheduled archival run failed",
      expect.any(Error),
    );
  });

  it("runs once per interval until stopped", async () => {
    vi.useFakeTimers();
    try {
      const { prisma } = makePrisma([]);
      const job = startArchiveJob({
        intervalMs: 1000,
        client: prisma,
        log: () => undefined,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(prisma.job.findMany).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(2000);
      expect(prisma.job.findMany).toHaveBeenCalledTimes(3);

      job.stop();
      await vi.advanceTimersByTimeAsync(5000);
      expect(prisma.job.findMany).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

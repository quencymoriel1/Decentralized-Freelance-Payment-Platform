/**
 * Validation tests for the `/api/escrow` build routes (issue #49).
 *
 * The bug these pin down: the build routes validated `escrowId` with
 * `z.number()`, which also accepts a fraction. A value such as `1.5` sailed
 * through validation and then reached `BigInt(1.5)` in the handler, where it
 * threw a `RangeError` — so a malformed request answered 500 instead of 400.
 *
 * The contract the routes now honour, asserted here per route:
 *   - a fractional id   → 400, not 500;
 *   - a negative id     → 400;
 *   - a non-numeric id  → 400;
 *   - a well-formed id  → accepted (the tx is built);
 *   - id 0              → accepted, because the contract's first escrow is id 0.
 *
 * The chain is stubbed (see the `@stellar/stellar-sdk` mock below), so nothing
 * here talks to a network: the subject is the API's own validation.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { Keypair } from "@stellar/stellar-sdk";
import { SignJWT } from "jose";
import { FUNDED_JOB_STATUS } from "../lib/jobStatus";
import type { IndexerStore } from "../indexer";

const CLIENT = Keypair.random().publicKey();
// A real contract strkey: `new Contract(...)` validates the id before the
// stubbed server ever sees the call.
const ESCROW_CONTRACT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";

process.env.ESCROW_CONTRACT_ID = ESCROW_CONTRACT;
process.env.XLM_CONTRACT_ID =
  "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
process.env.JWT_SECRET = "test_secret_that_is_at_least_32_chars_long!";

/** Every transaction the routes asked the chain to build, in order. */
const builtTxs = vi.hoisted(() => [] as unknown[]);

const h = vi.hoisted(() => ({
  job: { update: vi.fn(), updateMany: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn() },
  user: { findUnique: vi.fn() },
  milestone: { deleteMany: vi.fn(), createMany: vi.fn() },
  deliverable: { count: vi.fn() },
  indexerDeadLetter: { deleteMany: vi.fn(), findMany: vi.fn() },
  buildCreateArgs: vi.fn(),
  readEscrow: vi.fn(),
}));

vi.mock("../db", () => ({
  prisma: {
    job: h.job,
    user: h.user,
    milestone: h.milestone,
    deliverable: h.deliverable,
    indexerDeadLetter: h.indexerDeadLetter,
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({
        milestone: h.milestone,
        job: h.job,
        deliverable: h.deliverable,
        indexerDeadLetter: h.indexerDeadLetter,
      }),
  },
}));

vi.mock("../lib/escrowArgs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/escrowArgs")>();
  return {
    ...actual,
    buildCreateArgs: (...args: Parameters<typeof actual.buildCreateArgs>) => {
      h.buildCreateArgs(...args);
      return actual.buildCreateArgs(...args);
    },
  };
});

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk")>();

  const { MockSorobanRpcServer } = await import("../test/mockRpc");

  class TestServer extends MockSorobanRpcServer {
    async simulateTransaction(tx: unknown) {
      builtTxs.push(tx);
      return super.simulateTransaction(tx);
    }
  }

  return {
    ...actual,
    SorobanRpc: {
      ...actual.SorobanRpc,
      Server: TestServer,
      assembleTransaction: () => ({ build: () => ({ toXDR: () => "assembled-xdr" }) }),
    },
  };
});

let baseUrl: string;
let server: Server;

// The router is imported here rather than at the top of the file because it
// imports `config`, which reads the contract ids out of the environment at
// import time — and those are set above.
beforeAll(async () => {
  const { escrowRouter } = await import("../routes/escrow");
  const { errorHandler } = await import("../middleware/errorHandler");
  const { jsonReplacer } = await import("../lib/json");

  const app = express();
  // Mirrors app.ts: Prisma ids are BigInt, which JSON.stringify throws on.
  app.set("json replacer", jsonReplacer);
  app.use(express.json());
  app.use("/api/escrow", escrowRouter);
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
  builtTxs.length = 0;
  h.job.update.mockReset();
  h.job.updateMany.mockReset();
  h.job.findUnique.mockReset();
  h.job.findFirst.mockReset();
  h.user.findUnique.mockReset();
  h.milestone.deleteMany.mockReset();
  h.milestone.createMany.mockReset();
  h.deliverable.count.mockReset();
  h.indexerDeadLetter.deleteMany.mockReset();
  h.indexerDeadLetter.findMany.mockReset();
  h.buildCreateArgs.mockReset();
  h.readEscrow.mockReset();
  // `requireAuth` loads the caller's current session before the request handler.
  h.user.findUnique.mockResolvedValue({ id: "auth_user", sessions: [] });
});

/** A bearer token the `requireAuth` middleware accepts for `address`. */
async function tokenFor(address: string): Promise<string> {
  return new SignJWT({ sub: address })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(process.env.JWT_SECRET));
}

async function post(path: string, body: unknown = {}) {
  const res = await fetch(`${baseUrl}/api/escrow${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${await tokenFor(CLIENT)}`,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function put(path: string, body: unknown = {}) {
  const res = await fetch(`${baseUrl}/api/escrow${path}`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${await tokenFor(CLIENT)}`,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

// Each build route plus the extra body fields it needs beyond `escrowId`.
const BUILD_ROUTES: Array<[string, Record<string, unknown>]> = [
  ["/build/fund", {}],
  ["/build/cancel", {}],
  ["/build/release", { milestoneIndex: 0 }],
  ["/build/reclaim", {}],
  ["/build/reclaim-dispute", {}],
  ["/build/reclaim-milestone", { milestoneIndex: 0 }],
];

for (const [path, extra] of BUILD_ROUTES) {
  describe(`POST /api/escrow${path} — escrowId validation`, () => {
    it("rejects a fractional id with 400, not 500", async () => {
      const res = await post(path, { escrowId: 1.5, ...extra });
      expect(res.status).toBe(400);
      // The handler never ran, so no doomed transaction was built.
      expect(builtTxs).toHaveLength(0);
    });

    it("rejects a negative id with 400", async () => {
      const res = await post(path, { escrowId: -1, ...extra });
      expect(res.status).toBe(400);
      expect(builtTxs).toHaveLength(0);
    });

    it("rejects a non-numeric id with 400", async () => {
      const res = await post(path, { escrowId: "not-an-id", ...extra });
      expect(res.status).toBe(400);
    });

    it("rejects a missing id with 400", async () => {
      const res = await post(path, extra);
      expect(res.status).toBe(400);
    });

    it("accepts a well-formed id and builds the call", async () => {
      const res = await post(path, { escrowId: 7, ...extra });
      expect(res.status).toBe(200);
      expect(res.body.xdr).toBe("assembled-xdr");
      expect(builtTxs).toHaveLength(1);
    });
  });
}

describe("POST /api/escrow/build/release-partial", () => {
  const job = { asset: "XLM", client: { stellarAddress: CLIENT } };

  it("builds a release_partial call for the client", async () => {
    h.job.findUnique.mockResolvedValue(job);
    const res = await post("/build/release-partial", {
      escrowId: 3,
      milestoneIndex: 1,
      amount: 2.5,
    });
    expect(res.status).toBe(200);
    expect(res.body.xdr).toBe("assembled-xdr");
    expect(builtTxs).toHaveLength(1);
  });

  it("rejects a non-positive amount with 400", async () => {
    const res = await post("/build/release-partial", {
      escrowId: 3,
      milestoneIndex: 0,
      amount: 0,
    });
    expect(res.status).toBe(400);
    expect(builtTxs).toHaveLength(0);
  });

  it("answers 404 when no job is linked to the escrow", async () => {
    h.job.findUnique.mockResolvedValue(null);
    const res = await post("/build/release-partial", {
      escrowId: 3,
      milestoneIndex: 0,
      amount: 1,
    });
    expect(res.status).toBe(404);
  });

  it("answers 403 when the caller is not the client", async () => {
    h.job.findUnique.mockResolvedValue({
      asset: "XLM",
      client: { stellarAddress: Keypair.random().publicKey() },
    });
    const res = await post("/build/release-partial", {
      escrowId: 3,
      milestoneIndex: 0,
      amount: 1,
    });
    expect(res.status).toBe(403);
    expect(builtTxs).toHaveLength(0);
  });
});

describe("escrowId validation — zero-based ids", () => {
  it("accepts id 0, the first id the contract assigns", async () => {
    // `next_id` returns 0 for the first escrow (contracts/escrow/src/test.rs
    // asserts it), so a `.positive()` check would 400 a real escrow.
    const res = await post("/build/fund", { escrowId: 0 });
    expect(res.status).toBe(200);
    expect(res.body.xdr).toBe("assembled-xdr");
  });
});

describe("POST /api/escrow/build/create — job asset", () => {
  const job = {
    asset: "XLM",
    client: { stellarAddress: CLIENT },
    freelancer: { stellarAddress: CLIENT },
    escrowId: null,
    milestones: [{ index: 0, amount: { toString: () => "0.1" }, deadline: null }],
  };

  it("encodes the configured SAC and asset precision from the job", async () => {
    h.job.findUnique.mockResolvedValue(job);

    const res = await post("/build/create", {
      jobId: "job_1",
      freelancerAddress: CLIENT,
      expiryTimestamp: 2_000,
    });

    expect(res.status).toBe(200);
    expect(h.buildCreateArgs).toHaveBeenCalledWith(
      expect.objectContaining({
        token: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
        milestones: [{ amount: 1_000_000n, deadline: 2_000n }],
      }),
    );
  });

  it("rejects an asset not in the registry with a clear client error", async () => {
    h.job.findUnique.mockResolvedValue({ ...job, asset: "DOGE" });

    const res = await post("/build/create", {
      jobId: "job_1",
      freelancerAddress: CLIENT,
      expiryTimestamp: 2_000,
    });

    expect(res.status).toBe(400);
    const body = res.body as { error?: { message?: string } | string };
    expect(typeof body.error === "object" ? body.error?.message : body.error).toBe("Unknown asset: DOGE");
    expect(h.buildCreateArgs).not.toHaveBeenCalled();
  });
});

describe("POST /api/escrow/sync/:jobId — escrowId validation", () => {
  it("rejects a fractional id with 400 before touching the database", async () => {
    const res = await post("/sync/job_1", { escrowId: 1.5 });
    expect(res.status).toBe(400);
    expect(h.job.update).not.toHaveBeenCalled();
  });

  it("records a well-formed id", async () => {
    h.job.findUnique.mockResolvedValue({ id: "job_1", client: { stellarAddress: CLIENT } });
    h.job.update.mockResolvedValue({ id: "job_1", escrowId: 7n, status: FUNDED_JOB_STATUS });

    const res = await post("/sync/job_1", { escrowId: 7 });

    expect(res.status).toBe(200);
    expect(h.job.update).toHaveBeenCalledWith({
      where: { id: "job_1" },
      data: { escrowId: 7n, status: FUNDED_JOB_STATUS },
    });
    // The response the client sees carries the same status the indexer's
    // `funded` handler writes, so a subsequent indexer pass is a no-op (#43).
    expect(res.body.status).toBe("ACTIVE");
  });

  it("agrees with the indexer's funded handler on one status", async () => {
    // Simulates the event arriving after the sync: the job must not flip.
    h.job.findUnique.mockResolvedValue({ id: "job_1", client: { stellarAddress: CLIENT } });
    h.job.update.mockResolvedValue({ id: "job_1", escrowId: 7n, status: "ACTIVE" });

    await post("/sync/job_1", { escrowId: 7 });
    const synced = h.job.update.mock.calls.at(-1)?.[0].data.status;

    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const store = { job: { updateMany } } as unknown as IndexerStore;
    const { handleFunded } = await import("../indexer");
    await handleFunded(7n, store);
    const indexed = updateMany.mock.calls.at(-1)?.[0].data.status;

    expect(synced).toBe(indexed);
    expect(synced).toBe("ACTIVE");
  });
});

describe("POST /api/escrow/sync/:jobId — on-chain verification (issue #495)", () => {
  const FREELANCER = Keypair.random().publicKey();
  const OTHER = Keypair.random().publicKey();

  const job = {
    id: "job_1",
    asset: "XLM",
    escrowId: null,
    client: { stellarAddress: CLIENT },
    freelancer: { stellarAddress: FREELANCER },
    milestones: [
      { index: 0, amount: { toString: () => "0.1" } },
      { index: 1, amount: { toString: () => "0.2" } },
    ],
  };

  const onChainEscrow = {
    client: CLIENT,
    freelancer: FREELANCER,
    token: ESCROW_CONTRACT,
    status: "Funded",
    milestones: [
      { amount: 1_000_000n },
      { amount: 2_000_000n },
    ],
  };

  it("rejects a non-existent escrow without modifying the job", async () => {
    h.job.findUnique.mockResolvedValue(job);
    h.readEscrow.mockResolvedValue(null);

    const res = await post("/sync/job_1", { escrowId: 7 });

    expect(res.status).toBe(404);
    expect(h.job.update).not.toHaveBeenCalled();
    expect(h.job.updateMany).not.toHaveBeenCalled();
  });

  it("rejects an unfunded escrow without modifying the job", async () => {
    h.job.findUnique.mockResolvedValue(job);
    h.readEscrow.mockResolvedValue({ ...onChainEscrow, status: "Pending" });

    const res = await post("/sync/job_1", { escrowId: 7 });

    expect(res.status).toBe(400);
    expect(h.job.update).not.toHaveBeenCalled();
  });

  it("rejects an escrow whose client does not match the job client", async () => {
    h.job.findUnique.mockResolvedValue(job);
    h.readEscrow.mockResolvedValue({ ...onChainEscrow, client: OTHER });

    const res = await post("/sync/job_1", { escrowId: 7 });

    expect(res.status).toBe(400);
    expect(h.job.update).not.toHaveBeenCalled();
  });

  it("rejects an escrow whose token does not match the job asset", async () => {
    h.job.findUnique.mockResolvedValue(job);
    h.readEscrow.mockResolvedValue({ ...onChainEscrow, token: OTHER });

    const res = await post("/sync/job_1", { escrowId: 7 });

    expect(res.status).toBe(400);
    expect(h.job.update).not.toHaveBeenCalled();
  });

  it("rejects an escrow whose milestones do not match the job", async () => {
    h.job.findUnique.mockResolvedValue(job);
    h.readEscrow.mockResolvedValue({
      ...onChainEscrow,
      milestones: [{ amount: 1_000_000n }],
    });

    const res = await post("/sync/job_1", { escrowId: 7 });

    expect(res.status).toBe(400);
    expect(h.job.update).not.toHaveBeenCalled();
  });

  it("rejects an escrow already linked to another job", async () => {
    h.job.findUnique.mockResolvedValue(job);
    h.readEscrow.mockResolvedValue(onChainEscrow);
    h.job.findFirst.mockResolvedValue({ id: "job_other", escrowId: 7n });

    const res = await post("/sync/job_1", { escrowId: 7 });

    expect(res.status).toBe(409);
    expect(h.job.update).not.toHaveBeenCalled();
  });

  it("rejects a concurrent duplicate link detected atomically at update time", async () => {
    h.job.findUnique.mockResolvedValue(job);
    h.readEscrow.mockResolvedValue(onChainEscrow);
    h.job.findFirst.mockResolvedValue(null);
    // Another request won the race between the check and the update.
    h.job.updateMany.mockResolvedValue({ count: 0 });

    const res = await post("/sync/job_1", { escrowId: 7 });

    expect(res.status).toBe(409);
    expect(h.job.update).not.toHaveBeenCalled();
  });

  it("is idempotent when the job is already linked to the same escrow", async () => {
    h.job.findUnique.mockResolvedValue({ ...job, escrowId: 7n, status: FUNDED_JOB_STATUS });
    h.readEscrow.mockResolvedValue(onChainEscrow);
    h.job.findFirst.mockResolvedValue({ id: "job_1", escrowId: 7n });
    h.job.updateMany.mockResolvedValue({ count: 1 });

    const res = await post("/sync/job_1", { escrowId: 7 });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ACTIVE");
  });

  it("preserves dead-letter rows instead of deleting by error string", async () => {
    h.job.findUnique.mockResolvedValue(job);
    h.readEscrow.mockResolvedValue(onChainEscrow);
    h.job.findFirst.mockResolvedValue(null);
    h.job.updateMany.mockResolvedValue({ count: 1 });

    const res = await post("/sync/job_1", { escrowId: 7 });

    expect(res.status).toBe(200);
    expect(h.indexerDeadLetter.deleteMany).not.toHaveBeenCalled();
  });
});

describe("POST /api/escrow/build/create — freelancer, escrow and milestone validation (issue #496)", () => {
  const FREELANCER = Keypair.random().publicKey();
  const OTHER = Keypair.random().publicKey();

  const baseJob = {
    id: "job_1",
    asset: "XLM",
    escrowId: null,
    client: { stellarAddress: CLIENT },
    freelancer: { stellarAddress: FREELANCER },
    milestones: [
      { index: 0, amount: { toString: () => "0.1" }, deadline: null },
      { index: 1, amount: { toString: () => "0.2" }, deadline: null },
    ],
  };

  it("rejects a job with no assigned freelancer", async () => {
    h.job.findUnique.mockResolvedValue({ ...baseJob, freelancer: null });

    const res = await post("/build/create", {
      jobId: "job_1",
      freelancerAddress: FREELANCER,
      expiryTimestamp: 2_000,
    });

    expect(res.status).toBe(400);
    expect(h.buildCreateArgs).not.toHaveBeenCalled();
  });

  it("rejects a freelancerAddress that does not match the job's freelancer", async () => {
    h.job.findUnique.mockResolvedValue(baseJob);

    const res = await post("/build/create", {
      jobId: "job_1",
      freelancerAddress: OTHER,
      expiryTimestamp: 2_000,
    });

    expect(res.status).toBe(400);
    expect(h.buildCreateArgs).not.toHaveBeenCalled();
  });

  it("rejects a job that already has an escrowId", async () => {
    h.job.findUnique.mockResolvedValue({ ...baseJob, escrowId: 12n });

    const res = await post("/build/create", {
      jobId: "job_1",
      freelancerAddress: FREELANCER,
      expiryTimestamp: 2_000,
    });

    expect(res.status).toBe(409);
    expect(h.buildCreateArgs).not.toHaveBeenCalled();
  });

  it("rejects non-contiguous milestone indices", async () => {
    h.job.findUnique.mockResolvedValue({
      ...baseJob,
      milestones: [
        { index: 0, amount: { toString: () => "0.1" }, deadline: null },
        { index: 2, amount: { toString: () => "0.2" }, deadline: null },
      ],
    });

    const res = await post("/build/create", {
      jobId: "job_1",
      freelancerAddress: FREELANCER,
      expiryTimestamp: 2_000,
    });

    expect(res.status).toBe(400);
    expect(h.buildCreateArgs).not.toHaveBeenCalled();
  });

  it("encodes milestones in deterministic index order regardless of row order", async () => {
    h.job.findUnique.mockResolvedValue({
      ...baseJob,
      milestones: [
        { index: 1, amount: { toString: () => "0.2" }, deadline: null },
        { index: 0, amount: { toString: () => "0.1" }, deadline: null },
      ],
    });

    const res = await post("/build/create", {
      jobId: "job_1",
      freelancerAddress: FREELANCER,
      expiryTimestamp: 2_000,
    });

    expect(res.status).toBe(200);
    expect(h.buildCreateArgs).toHaveBeenCalledWith(
      expect.objectContaining({
        milestones: [
          { amount: 1_000_000n, deadline: 2_000n },
          { amount: 2_000_000n, deadline: 2_000n },
        ],
      }),
    );
  });
});

describe("Milestone updates deliverable preservation (issue #270)", () => {
  it("rejects PUT /:escrowId/milestones with 400 when attached deliverables exist", async () => {
    h.job.findUnique.mockResolvedValue({
      id: "job_1",
      escrowId: 10n,
      asset: "XLM",
      client: { stellarAddress: CLIENT },
      milestones: [
        {
          id: "m_1",
          index: 0,
          deliverables: [{ id: "d_1", fileName: "design.png" }],
        },
      ],
    });

    const res = await put("/10/milestones", {
      milestones: [{ amount: 100 }],
    });

    expect(res.status).toBe(400);
    const body = res.body as { error?: { message?: string } | string };
    expect(String(typeof body.error === "object" ? body.error?.message : body.error)).toMatch(/deliverables/i);
    expect(h.milestone.deleteMany).not.toHaveBeenCalled();
  });

  it("rejects POST /build/update-milestones with 400 when attached deliverables exist", async () => {
    h.job.findUnique.mockResolvedValue({
      id: "job_1",
      escrowId: 10n,
      asset: "XLM",
      client: { stellarAddress: CLIENT },
      milestones: [
        {
          id: "m_1",
          index: 0,
          deliverables: [{ id: "d_1", fileName: "design.png" }],
        },
      ],
    });

    const res = await post("/build/update-milestones", {
      escrowId: 10,
      milestones: [{ amount: 100 }],
    });

    expect(res.status).toBe(400);
    const body = res.body as { error?: { message?: string } | string };
    expect(String(typeof body.error === "object" ? body.error?.message : body.error)).toMatch(/deliverables/i);
  });

  it("allows PUT /:escrowId/milestones when no deliverables are attached", async () => {
    h.job.findUnique.mockResolvedValue({
      id: "job_1",
      escrowId: 10n,
      asset: "XLM",
      client: { stellarAddress: CLIENT },
      milestones: [
        {
          id: "m_1",
          index: 0,
          deliverables: [],
        },
      ],
    });
    h.job.update.mockResolvedValue({
      id: "job_1",
      totalAmount: "100",
      milestones: [{ index: 0, amount: "100" }],
    });

    const res = await put("/10/milestones", {
      milestones: [{ amount: 100 }],
    });

    expect(res.status).toBe(200);
    expect(h.milestone.deleteMany).toHaveBeenCalledWith({ where: { jobId: "job_1" } });
  });
});

describe("POST /api/escrow/build/milestones-batch (issue #266)", () => {
  const baseJob = {
    id: "job_1",
    escrowId: 10n,
    asset: "XLM",
    client: { stellarAddress: CLIENT },
    milestones: [
      { id: "m_0", index: 0, amount: "100", description: "First", deadline: null, deliverables: [] },
      { id: "m_1", index: 1, amount: "200", description: "Second", deadline: null, deliverables: [] },
    ],
  };

  it("applies add, update, and remove mutations in batch and builds valid XDR", async () => {
    h.job.findUnique.mockResolvedValue(baseJob);

    const res = await post("/build/milestones-batch", {
      escrowId: 10,
      operations: [
        { type: "add", amount: 300, description: "Third" },
        { type: "update", index: 0, amount: 150 },
        { type: "remove", index: 1 },
      ],
    });

    expect(res.status).toBe(200);
    expect(res.body.xdr).toBe("assembled-xdr");
    const milestones = res.body.milestones as Array<{ amount: number; description?: string }>;
    expect(milestones).toHaveLength(2);
    expect(milestones[0].amount).toBe(150);
    expect(milestones[1].amount).toBe(300);
  });

  it("rejects batch if removing all milestones leaves 0 milestones", async () => {
    h.job.findUnique.mockResolvedValue({
      ...baseJob,
      milestones: [{ id: "m_0", index: 0, amount: "100", deliverables: [] }],
    });

    const res = await post("/build/milestones-batch", {
      escrowId: 10,
      operations: [{ type: "remove", index: 0 }],
    });

    expect(res.status).toBe(400);
    const body = res.body as { error?: { message?: string } | string };
    expect(String(typeof body.error === "object" ? body.error?.message : body.error)).toMatch(/count must be between 1 and 20/i);
  });

  it("rejects batch resulting in more than 20 milestones", async () => {
    h.job.findUnique.mockResolvedValue(baseJob);

    const extraOps = Array.from({ length: 19 }, (_, i) => ({
      type: "add" as const,
      amount: 10,
      description: `Extra ${i}`,
    }));

    const res = await post("/build/milestones-batch", {
      escrowId: 10,
      operations: extraOps,
    });

    expect(res.status).toBe(400);
    const b2 = res.body as { error?: { message?: string } | string };
    expect(String(typeof b2.error === "object" ? b2.error?.message : b2.error)).toMatch(/count must be between 1 and 20/i);
  });

  it("rejects operations with out-of-bounds indices", async () => {
    h.job.findUnique.mockResolvedValue(baseJob);

    const res = await post("/build/milestones-batch", {
      escrowId: 10,
      operations: [{ type: "remove", index: 99 }],
    });

    expect(res.status).toBe(400);
    const b3 = res.body as { error?: { message?: string } | string };
    expect(String(typeof b3.error === "object" ? b3.error?.message : b3.error)).toMatch(/invalid index/i);
  });
});

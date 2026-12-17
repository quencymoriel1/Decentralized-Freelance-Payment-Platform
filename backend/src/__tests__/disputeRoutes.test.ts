/**
 * Route-level tests for `/api/disputes` — the parts of issue #86 that live in
 * the API rather than in the indexer.
 *
 * The chain is stubbed (see the `@stellar/stellar-sdk` mock), so nothing here
 * talks to a network: the subject is the API's own sequencing.
 *
 *   - `POST /` records the reason (the only copy of it that exists) on a row
 *     keyed on the job, before the contract has minted an id;
 *   - `POST /:id/raise` builds `dispute.raise(escrow_id, escrow_contract,
 *     raised_by, reason)` with the escrow contract — not the id — and the
 *     *stored* reason, so the string the panel reads cannot drift from the
 *     string the contract received;
 *   - `POST /:id/sync` records the id, and `POST /:id/resolve` — a 409 before
 *     that — builds `arbitrate` once it exists.
 *
 * The last test is the API-side proof of the issue: `dispute.raise` is the call
 * the platform never made, and the resolve that depended on it now succeeds.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { Address, Keypair, scValToNative } from "@stellar/stellar-sdk";
import type { Transaction } from "@stellar/stellar-sdk";
import { SignJWT } from "jose";

// Addresses must be real account strkeys because the routes encode them; the
// contract ids must be real contract strkeys. Both are generated rather than
// fixed, since nothing about their values is under test.

const CLIENT = Keypair.random().publicKey();
const FREELANCER = Keypair.random().publicKey();
const STRANGER = Keypair.random().publicKey();
const ARBITRATOR = Keypair.random().publicKey();
// The escrow contract is both the cross-call target and (here) the dispute
// contract's own id.
const ESCROW_CONTRACT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
const DISPUTE_CONTRACT = "CA5GXR4LVH5DYGB2RZDFAM3VNJW6LQ5EKUKURSLZBJGAH7LFJAOHKSET";

process.env.ESCROW_CONTRACT_ID = ESCROW_CONTRACT;
process.env.DISPUTE_CONTRACT_ID = DISPUTE_CONTRACT;
process.env.ARBITRATOR_ADDRESSES = ARBITRATOR;

/** Every transaction the routes asked the chain to build, in order. */
const builtTxs = vi.hoisted(() => [] as unknown[]);

const h = vi.hoisted(() => ({
  dispute: {
    upsert: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    findUnique: vi.fn(),
    findFirst: vi.fn(),
  },
  attempt: {
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  job: {
    findUnique: vi.fn(),
  },
  user: {
    findUnique: vi.fn(),
  },
  notifyDisputeOpened: vi.fn(),
  verifyDisputeOwnership: vi.fn(),
  verifyResolutionTransaction: vi.fn(),
  fetchOnChainDispute: vi.fn(),
  fetchOnChainEscrow: vi.fn(),
  fetchDisputeIdForEscrow: vi.fn(),
  simulateFailure: null as string | null,
}));

// The panel read is its own concern (see arbitratorPanel.test.ts); stubbing it
// keeps the on-chain `arbitrators()` simulation out of `builtTxs`.
vi.mock("../lib/arbitratorPanel", () => ({
  getArbitratorPanel: async () => (process.env.ARBITRATOR_ADDRESSES ?? "").split(",").filter(Boolean),
}));

vi.mock("../lib/notifications", () => ({
  notifyDisputeOpened: h.notifyDisputeOpened,
}));

vi.mock("../lib/disputeVerification", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/disputeVerification")>();
  return {
    ...actual,
    verifyDisputeOwnership: h.verifyDisputeOwnership,
    verifyResolutionTransaction: h.verifyResolutionTransaction,
    fetchOnChainDispute: h.fetchOnChainDispute,
    fetchOnChainEscrow: h.fetchOnChainEscrow,
    fetchDisputeIdForEscrow: h.fetchDisputeIdForEscrow,
  };
});

vi.mock("../db", () => ({
  prisma: {
    dispute: h.dispute,
    disputeResolutionAttempt: h.attempt,
    job: h.job,
    user: h.user,
    $transaction: async (callback: (tx: unknown) => Promise<unknown>) =>
      callback({ dispute: h.dispute, disputeResolutionAttempt: h.attempt }),
  },
}));

// `getAsset` is wrapped rather than replaced so the registry stays real for
// every test; one test overrides it with a non-7-decimal asset, which the
// current registry does not ship, to prove the route reads the job's decimals
// instead of a hardcoded 1e7 (issue #35).
vi.mock("../lib/assets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/assets")>();
  return { ...actual, getAsset: vi.fn(actual.getAsset) };
});

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk")>();

  // The real pipeline needs a funded account and a live RPC node; these tests
  // only need the transaction it produced. A real `Account` keeps the real
  // `TransactionBuilder` running, and every simulated tx is captured so the
  // invocation and its arguments can be decoded below.
  class FakeServer {
    async getAccount(address: string) {
      return new actual.Account(address, "1");
    }

    async simulateTransaction(tx: unknown) {
      builtTxs.push(tx);
      if (h.simulateFailure) return { error: h.simulateFailure };
      return { result: { retval: actual.xdr.ScVal.scvVoid() } };
    }
  }

  return {
    ...actual,
    SorobanRpc: {
      ...actual.SorobanRpc,
      Server: FakeServer,
      assembleTransaction: () => ({ build: () => ({ toXDR: () => "assembled-xdr" }) }),
    },
  };
});

let baseUrl: string;
let server: Server;

// The router is imported here rather than at the top of the file because it
// imports `config`, which reads the contract ids and the arbitrator allowlist
// out of the environment at import time — and those are set above.
beforeAll(async () => {
  const { disputesRouter } = await import("../routes/disputes");
  const { errorHandler } = await import("../middleware/errorHandler");
  const { jsonReplacer } = await import("../lib/json");

  const app = express();
  // Mirrors app.ts: Prisma ids are BigInt, which JSON.stringify throws on.
  app.set("json replacer", jsonReplacer);
  app.use(express.json());
  app.use("/api/disputes", disputesRouter);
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
  h.simulateFailure = null;
  for (const fn of [
    h.dispute.upsert,
    h.dispute.update,
    h.dispute.updateMany,
    h.dispute.findUnique,
    h.dispute.findFirst,
    h.attempt.findFirst,
    h.attempt.create,
    h.attempt.update,
    h.attempt.updateMany,
    h.notifyDisputeOpened,
    h.verifyDisputeOwnership,
    h.verifyResolutionTransaction,
    h.fetchOnChainDispute,
    h.fetchOnChainEscrow,
    h.fetchDisputeIdForEscrow,
    h.job.findUnique,
    h.user.findUnique,
  ]) {
    fn.mockReset();
  }
  h.attempt.update.mockResolvedValue({});
  // `requireAuth` loads the caller's current session before the request handler.
  h.user.findUnique.mockImplementation(
    ({ where, select }: { where: { stellarAddress: string }; select?: { sessions?: unknown } }) =>
      Promise.resolve(
        select?.sessions
          ? { id: `auth_${where.stellarAddress}`, sessions: [] }
          : { id: `user_${where.stellarAddress}`, stellarAddress: where.stellarAddress },
      ),
  );
});

/** A bearer token the `requireAuth` middleware accepts for `address`. */
async function tokenFor(address: string): Promise<string> {
  return new SignJWT({ sub: address })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(process.env.JWT_SECRET));
}

/** The stored dispute, with its job and both parties, as the routes load it. */
function disputeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "dispute_1",
    jobId: "job_1",
    onChainId: null,
    raisedByAddress: CLIENT,
    reason: "The final milestone was never delivered",
    status: "PENDING",
    clientShare: null,
    freelancerShare: null,
    createdAt: new Date(),
    resolvedAt: null,
    job: {
      id: "job_1",
      escrowId: 7n,
      asset: "USDC",
      client: { stellarAddress: CLIENT },
      freelancer: { stellarAddress: FREELANCER },
    },
    ...overrides,
  };
}

/** The job `POST /` authorizes the caller against. */
const jobRow = () => ({
  id: "job_1",
  escrowId: 7n,
  client: { stellarAddress: CLIENT },
  freelancer: { stellarAddress: FREELANCER },
});

const VERIFIED_AT = "2026-12-16T00:00:00.000Z";

function verifiedDispute(overrides: Record<string, unknown> = {}) {
  return {
    dispute: {
      disputeId: 3n,
      escrowId: 7n,
      escrowContract: ESCROW_CONTRACT,
      raisedBy: CLIENT,
      reason: "",
      status: "Raised",
      raisedAt: 0n,
      clientShare: 0n,
      freelancerShare: 0n,
      ...overrides,
    },
    evidence: {
      disputeId: "3",
      escrowId: "7",
      escrowContract: ESCROW_CONTRACT,
      raisedBy: CLIENT,
      disputeForId: "3",
      verifiedAt: VERIFIED_AT,
    },
  };
}

function onChainEscrow(amount = 25_000_000n, releasedAmount = 0n) {
  return {
    client: CLIENT,
    freelancer: FREELANCER,
    token: ESCROW_CONTRACT,
    totalAmount: amount,
    milestones: [{ amount, released: false, releasedAmount, deadline: 0n }],
    status: "Disputed",
    createdAt: 0n,
    expiry: 0n,
  };
}

function pendingAttempt(overrides: Record<string, unknown> = {}) {
  return {
    id: "attempt_1",
    disputeId: "dispute_1",
    requestedByAddress: ARBITRATOR,
    clientShare: "2.5",
    freelancerShare: "0",
    clientShareBase: "25000000",
    freelancerShareBase: "0",
    status: "PENDING",
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

async function post(
  path: string,
  address: string,
  body: unknown = {},
  extraHeaders: Record<string, string> = {},
) {
  const res = await fetch(`${baseUrl}/api/disputes${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${await tokenFor(address)}`,
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    headers: res.headers,
    body: (await res.json()) as Record<string, unknown>,
  };
}

async function get(path: string) {
  const res = await fetch(`${baseUrl}/api/disputes${path}`);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/**
 * The contract name, address and decoded arguments of the last transaction the
 * routes built — an assertion on the call the platform makes, not merely that
 * something was built.
 */
function lastInvocation(): { contract: string; name: string; args: unknown[] } {
  const tx = builtTxs.at(-1) as Transaction;
  const op = tx.toEnvelope().v1().tx().operations()[0];
  const invoke = op.body().invokeHostFunctionOp().hostFunction().invokeContract();
  return {
    contract: Address.fromScAddress(invoke.contractAddress()).toString(),
    name: invoke.functionName().toString(),
    args: invoke.args().map((arg) => scValToNative(arg)),
  };
}

describe("POST /api/disputes", () => {
  beforeEach(() => {
    h.job.findUnique.mockResolvedValue(jobRow());
    h.dispute.findUnique.mockResolvedValue(null);
  });

  it("records the reason before the chain has minted an id", async () => {
    h.dispute.upsert.mockResolvedValue(disputeRow());

    const res = await post("/", CLIENT, {
      jobId: "job_1",
      reason: "The final milestone was never delivered",
    });

    expect(res.status).toBe(201);
    // Keyed on the job, not on an id that does not exist yet: that key is what
    // keeps the row single when `dispute.raise` later attaches one.
    expect(h.dispute.upsert).toHaveBeenCalledWith({
      where: { jobId: "job_1" },
      create: {
        jobId: "job_1",
        raisedByAddress: CLIENT,
        reason: "The final milestone was never delivered",
        // The row is an intent until `dispute.raise` confirms (#32).
        status: "PENDING",
      },
      update: {},
    });
    expect(res.body.xdr).toBe("assembled-xdr");
    // Step 1 only: `dispute.raise` is a separate transaction, built by /raise.
    expect(lastInvocation()).toMatchObject({ contract: ESCROW_CONTRACT, name: "open_dispute" });
  });

  it("is idempotent per job so a retry after open_dispute does not rebuild it (#515)", async () => {
    h.dispute.findUnique.mockResolvedValue(disputeRow());
    h.dispute.update.mockResolvedValue(disputeRow({ raiseTxHash: "tx-raise" }));

    const res = await post("/", CLIENT, {
      jobId: "job_1",
      reason: "The final milestone was never delivered",
      txHash: "tx-raise",
    });

    expect(res.status).toBe(201);
    expect(res.body.xdr).toBeNull();
    // The first caller's reason is preserved; the hash is attached on retry.
    expect(h.dispute.upsert).not.toHaveBeenCalled();
    expect(h.dispute.update).toHaveBeenCalledWith({
      where: { id: "dispute_1" },
      data: { raiseTxHash: "tx-raise" },
    });
    expect(builtTxs).toHaveLength(0);
  });

  it("refuses a stranger", async () => {
    const res = await post("/", STRANGER, {
      jobId: "job_1",
      reason: "I am not a party to this job",
    });

    expect(res.status).toBe(403);
    expect(h.dispute.upsert).not.toHaveBeenCalled();
    expect(builtTxs).toHaveLength(0);
  });

  it("rejects a reason shorter than the 10 characters the panel needs", async () => {
    const res = await post("/", CLIENT, { jobId: "job_1", reason: "too short" });

    expect(res.status).toBe(400);
    expect(h.dispute.upsert).not.toHaveBeenCalled();
  });
});

describe("GET /api/disputes/:id", () => {
  it("hides a dispute that was built but never submitted", async () => {
    // The row exists (with its reason) but has no on-chain id, so it is the
    // phantom dispute #32 describes. The route must not report it.
    h.dispute.findFirst.mockResolvedValue(null);

    const res = await get("/dispute_1");

    expect(res.status).toBe(404);
    expect(h.dispute.findFirst).toHaveBeenCalledWith({
      where: { id: "dispute_1", onChainId: { not: null } },
      include: { job: true },
    });
  });

  it("returns the dispute once the on-chain id is recorded", async () => {
    h.dispute.findFirst.mockResolvedValue(disputeRow({ onChainId: 3n, status: "RAISED" }));

    const res = await get("/dispute_1");

    expect(res.status).toBe(200);
    expect(res.body.onChainId).toBe("3");
  });
});

describe("POST /api/disputes/:id/raise", () => {
  beforeEach(() => h.dispute.findUnique.mockResolvedValue(disputeRow()));

  it("builds dispute.raise with the escrow contract and the stored reason", async () => {
    const res = await post("/dispute_1/raise", CLIENT);

    expect(res.status).toBe(200);
    expect(res.body.xdr).toBe("assembled-xdr");

    expect(lastInvocation()).toEqual({
      contract: DISPUTE_CONTRACT,
      name: "raise",
      args: [
        7n,
        // The escrow *contract* address, because `raise` cross-calls it to check
        // the escrow is Disputed and the raiser is a party.
        ESCROW_CONTRACT,
        CLIENT,
        // The reason comes back out of the row, not from the request body.
        "The final milestone was never delivered",
      ],
    });
  });

  it("is available to the freelancer too", async () => {
    const res = await post("/dispute_1/raise", FREELANCER);

    expect(res.status).toBe(200);
    expect(lastInvocation().args[2]).toBe(FREELANCER);
  });

  it("refuses a stranger", async () => {
    const res = await post("/dispute_1/raise", STRANGER);

    expect(res.status).toBe(403);
    expect(builtTxs).toHaveLength(0);
  });

  it("refuses to raise a dispute that is already on-chain", async () => {
    h.dispute.findUnique.mockResolvedValue(disputeRow({ onChainId: 3n }));

    const res = await post("/dispute_1/raise", CLIENT);

    expect(res.status).toBe(409);
    expect(builtTxs).toHaveLength(0);
  });
});

describe("POST /api/disputes/reconcile", () => {
  beforeEach(() => {
    h.job.findUnique.mockResolvedValue(jobRow());
  });

  it("finds the on-chain id with dispute_for, verifies it and creates the missing row (#515)", async () => {
    h.dispute.findUnique.mockResolvedValue(null);
    h.fetchDisputeIdForEscrow.mockResolvedValue(3n);
    h.verifyDisputeOwnership.mockResolvedValue(verifiedDispute());
    h.dispute.upsert.mockResolvedValue(
      disputeRow({ onChainId: 3n, status: "RAISED", raiseTxHash: "tx-raise" }),
    );

    const res = await post("/reconcile", CLIENT, {
      jobId: "job_1",
      reason: "The final milestone was never delivered",
      txHash: "tx-raise",
    });

    expect(res.status).toBe(200);
    expect(res.body.reconciled).toBe(true);
    expect(res.body.onChainId).toBe("3");
    expect(h.fetchDisputeIdForEscrow).toHaveBeenCalledWith(7n);
    expect(h.verifyDisputeOwnership).toHaveBeenCalledWith({
      onChainId: 3n,
      escrowId: 7n,
      participants: [CLIENT, FREELANCER],
    });
    expect(h.dispute.upsert).toHaveBeenCalledWith({
      where: { jobId: "job_1" },
      create: {
        jobId: "job_1",
        reason: "The final milestone was never delivered",
        onChainId: 3n,
        raisedByAddress: CLIENT,
        status: "RAISED",
        onChainVerifiedAt: new Date(VERIFIED_AT),
        verificationEvidence: expect.objectContaining({
          disputeId: "3",
          disputeForId: "3",
          verifiedAt: VERIFIED_AT,
        }),
        raiseTxHash: "tx-raise",
      },
      update: expect.objectContaining({ onChainId: 3n, raiseTxHash: "tx-raise" }),
    });
    expect(h.notifyDisputeOpened).toHaveBeenCalledTimes(1);
  });

  it("is idempotent for an already linked dispute and does not re-notify", async () => {
    h.dispute.findUnique.mockResolvedValue(
      disputeRow({ onChainId: 3n, status: "RAISED" }),
    );
    h.verifyDisputeOwnership.mockResolvedValue(verifiedDispute());
    h.dispute.upsert.mockResolvedValue(disputeRow({ onChainId: 3n, status: "RAISED" }));

    const res = await post("/reconcile", CLIENT, { jobId: "job_1" });

    expect(res.status).toBe(200);
    expect(h.fetchDisputeIdForEscrow).not.toHaveBeenCalled();
    expect(h.notifyDisputeOpened).not.toHaveBeenCalled();
  });

  it("rejects a supplied id that conflicts with the linked dispute", async () => {
    h.dispute.findUnique.mockResolvedValue(
      disputeRow({ onChainId: 4n, status: "RAISED" }),
    );

    const res = await post("/reconcile", CLIENT, { jobId: "job_1", onChainId: 3 });

    expect(res.status).toBe(409);
    expect(h.verifyDisputeOwnership).not.toHaveBeenCalled();
    expect(h.dispute.upsert).not.toHaveBeenCalled();
    expect(h.notifyDisputeOpened).not.toHaveBeenCalled();
  });

  it("returns 409 when no on-chain dispute exists for the escrow", async () => {
    h.dispute.findUnique.mockResolvedValue(null);
    h.fetchDisputeIdForEscrow.mockResolvedValue(null);

    const res = await post("/reconcile", CLIENT, { jobId: "job_1" });

    expect(res.status).toBe(409);
    expect(h.dispute.upsert).not.toHaveBeenCalled();
  });

  it("propagates ownership verification failures without writing", async () => {
    h.dispute.findUnique.mockResolvedValue(null);
    h.fetchDisputeIdForEscrow.mockResolvedValue(3n);
    const { AppError } = await import("../middleware/errorHandler");
    h.verifyDisputeOwnership.mockRejectedValue(
      new AppError(409, "On-chain dispute belongs to a different escrow"),
    );

    const res = await post("/reconcile", CLIENT, { jobId: "job_1", reason: "Recovered reason here" });

    expect(res.status).toBe(409);
    expect(h.dispute.upsert).not.toHaveBeenCalled();
    expect(h.notifyDisputeOpened).not.toHaveBeenCalled();
  });

  it("maps a unique-constraint race to 409", async () => {
    h.dispute.findUnique.mockResolvedValue(null);
    h.fetchDisputeIdForEscrow.mockResolvedValue(3n);
    h.verifyDisputeOwnership.mockResolvedValue(verifiedDispute());
    h.dispute.upsert.mockRejectedValue(Object.assign(new Error("duplicate"), { code: "P2002" }));

    const res = await post("/reconcile", CLIENT, { jobId: "job_1" });

    expect(res.status).toBe(409);
    expect(h.notifyDisputeOpened).not.toHaveBeenCalled();
  });

  it("refuses a stranger", async () => {
    const res = await post("/reconcile", STRANGER, { jobId: "job_1" });

    expect(res.status).toBe(403);
    expect(h.fetchDisputeIdForEscrow).not.toHaveBeenCalled();
  });
});

describe("POST /api/disputes/:id/sync", () => {
  beforeEach(() => {
    h.dispute.findUnique.mockResolvedValue(disputeRow());
    h.verifyDisputeOwnership.mockResolvedValue(verifiedDispute());
  });

  it("records a verified on-chain id and its verification evidence", async () => {
    const linked = disputeRow({
      onChainId: 3n,
      status: "RAISED",
      onChainVerifiedAt: new Date(VERIFIED_AT),
    });
    h.dispute.findUnique
      .mockResolvedValueOnce(disputeRow())
      .mockResolvedValueOnce(linked);
    h.dispute.updateMany.mockResolvedValue({ count: 1 });

    const res = await post("/dispute_1/sync", CLIENT, { onChainId: 3 });

    expect(res.status).toBe(200);
    expect(res.body.onChainId).toBe("3");
    expect(h.verifyDisputeOwnership).toHaveBeenCalledWith({
      onChainId: 3n,
      escrowId: 7n,
      participants: [CLIENT, FREELANCER],
    });
    expect(h.dispute.updateMany).toHaveBeenCalledWith({
      where: { id: "dispute_1", onChainId: null },
      data: expect.objectContaining({
        onChainId: 3n,
        status: "RAISED",
        raisedByAddress: CLIENT,
        onChainVerifiedAt: new Date(VERIFIED_AT),
        verificationEvidence: expect.objectContaining({ disputeForId: "3" }),
      }),
    });
    expect(h.notifyDisputeOpened).toHaveBeenCalledTimes(1);
  });

  it("records the raise transaction hash when supplied", async () => {
    h.dispute.findUnique
      .mockResolvedValueOnce(disputeRow())
      .mockResolvedValueOnce(disputeRow({ onChainId: 3n, raiseTxHash: "tx-raise" }));
    h.dispute.updateMany.mockResolvedValue({ count: 1 });

    const res = await post("/dispute_1/sync", CLIENT, {
      onChainId: 3,
      txHash: "tx-raise",
    });

    expect(res.status).toBe(200);
    expect(h.dispute.updateMany).toHaveBeenCalledWith({
      where: { id: "dispute_1", onChainId: null },
      data: expect.objectContaining({ raiseTxHash: "tx-raise" }),
    });
  });

  it("rejects a foreign or nonexistent dispute without writing (#514)", async () => {
    const { AppError } = await import("../middleware/errorHandler");
    h.verifyDisputeOwnership.mockRejectedValue(
      new AppError(409, "On-chain dispute belongs to a different escrow"),
    );

    const res = await post("/dispute_1/sync", CLIENT, { onChainId: 99 });

    expect(res.status).toBe(409);
    expect(h.dispute.updateMany).not.toHaveBeenCalled();
    expect(h.notifyDisputeOpened).not.toHaveBeenCalled();
  });

  it("returns 400 when the on-chain dispute does not exist", async () => {
    const { AppError } = await import("../middleware/errorHandler");
    h.verifyDisputeOwnership.mockRejectedValue(
      new AppError(400, "On-chain dispute not found"),
    );

    const res = await post("/dispute_1/sync", CLIENT, { onChainId: 99 });

    expect(res.status).toBe(400);
    expect(h.dispute.updateMany).not.toHaveBeenCalled();
  });

  it("is idempotent for the same on-chain id and does not double-notify", async () => {
    h.dispute.findUnique.mockResolvedValue(
      disputeRow({ onChainId: 3n, status: "RAISED" }),
    );

    const res = await post("/dispute_1/sync", CLIENT, { onChainId: 3 });

    expect(res.status).toBe(200);
    expect(res.body.onChainId).toBe("3");
    expect(h.verifyDisputeOwnership).not.toHaveBeenCalled();
    expect(h.dispute.updateMany).not.toHaveBeenCalled();
    expect(h.notifyDisputeOpened).not.toHaveBeenCalled();
  });

  it("rejects syncing a different id onto an already linked dispute", async () => {
    h.dispute.findUnique.mockResolvedValue(
      disputeRow({ onChainId: 4n, status: "RAISED" }),
    );

    const res = await post("/dispute_1/sync", CLIENT, { onChainId: 3 });

    expect(res.status).toBe(409);
    expect(h.verifyDisputeOwnership).not.toHaveBeenCalled();
    expect(h.dispute.updateMany).not.toHaveBeenCalled();
  });

  it("only notifies the writer that wins the compare-and-set race", async () => {
    h.dispute.findUnique
      .mockResolvedValueOnce(disputeRow())
      .mockResolvedValueOnce(disputeRow({ onChainId: 3n, status: "RAISED" }));
    h.dispute.updateMany.mockResolvedValue({ count: 0 });

    const res = await post("/dispute_1/sync", CLIENT, { onChainId: 3 });

    expect(res.status).toBe(200);
    expect(res.body.onChainId).toBe("3");
    expect(h.notifyDisputeOpened).not.toHaveBeenCalled();
  });

  it("rejects a concurrent writer that attached a different id", async () => {
    h.dispute.findUnique
      .mockResolvedValueOnce(disputeRow())
      .mockResolvedValueOnce(disputeRow({ onChainId: 4n, status: "RAISED" }));
    h.dispute.updateMany.mockResolvedValue({ count: 0 });

    const res = await post("/dispute_1/sync", CLIENT, { onChainId: 3 });

    expect(res.status).toBe(409);
    expect(h.notifyDisputeOpened).not.toHaveBeenCalled();
  });

  it("refuses a stranger", async () => {
    const res = await post("/dispute_1/sync", STRANGER, { onChainId: 3 });

    expect(res.status).toBe(403);
    expect(h.dispute.updateMany).not.toHaveBeenCalled();
  });
});

describe("POST /api/disputes/:id/resolve", () => {
  const split = { clientShare: 2.5, freelancerShare: 0 };

  beforeEach(async () => {
    const { clearIdempotencyCache } = await import("../middleware/idempotency");
    clearIdempotencyCache();
    h.fetchOnChainDispute.mockResolvedValue(verifiedDispute().dispute);
    h.fetchOnChainEscrow.mockResolvedValue(onChainEscrow());
    h.attempt.findFirst.mockResolvedValue(null);
    h.attempt.create.mockImplementation(
      ({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: "attempt_1", ...data, createdAt: new Date() }),
    );
  });

  it("refuses while the dispute has no on-chain id, and says what to call", async () => {
    h.dispute.findUnique.mockResolvedValue(disputeRow());

    const res = await post("/dispute_1/resolve", ARBITRATOR, split);

    type ErrBody = { error?: { message?: string } | string };
    const body = res.body as ErrBody;
    expect(res.status).toBe(409);
    expect(String(typeof body.error === "object" ? body.error?.message : body.error)).toMatch(/raise/);
    expect(String(typeof body.error === "object" ? body.error?.message : body.error)).toMatch(/sync/);
    // Nothing was built: arbitrate has no id to key on.
    expect(builtTxs).toHaveLength(0);
    expect(h.dispute.update).not.toHaveBeenCalled();
    expect(h.dispute.updateMany).not.toHaveBeenCalled();
    expect(h.attempt.create).not.toHaveBeenCalled();
  });

  it("records a pending attempt and builds arbitrate without mutating the dispute (#513)", async () => {
    // The sequence the flow requires: the API row, the id `dispute.raise`
    // returned, then a ruling.
    h.dispute.findUnique.mockResolvedValue(disputeRow({ onChainId: 3n, status: "RAISED" }));

    const res = await post("/dispute_1/resolve", ARBITRATOR, split);

    expect(res.status).toBe(200);
    expect(res.body.xdr).toBe("assembled-xdr");
    expect(lastInvocation()).toEqual({
      contract: DISPUTE_CONTRACT,
      name: "arbitrate",
      // The on-chain dispute id the raise returned, and the split in stroops.
      args: [3n, 25_000_000n, 0n],
    });
    expect(h.attempt.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        disputeId: "dispute_1",
        requestedByAddress: ARBITRATOR,
        clientShare: "2.5",
        freelancerShare: "0",
        clientShareBase: "25000000",
        freelancerShareBase: "0",
        status: "PENDING",
      }),
    });
    // #513: resolving is not persisted until /resolve/confirm verifies the tx.
    expect(h.dispute.update).not.toHaveBeenCalled();
    expect(h.dispute.updateMany).not.toHaveBeenCalled();
  });

  it("converts shares with the job's asset decimals, not a hardcoded 1e7", async () => {
    // A 2-decimal asset: 2.5 whole units is 250 base units, where the old
    // `Math.round(share * 1e7)` would have produced 25,000,000.
    const { getAsset } = await import("../lib/assets");
    vi.mocked(getAsset).mockReturnValueOnce({
      symbol: "TST",
      decimals: 2,
      configKey: "USDC_CONTRACT_ID",
    });
    h.fetchOnChainEscrow.mockResolvedValue(onChainEscrow(250n));
    h.dispute.findUnique.mockResolvedValue(
      disputeRow({
        onChainId: 3n,
        status: "RAISED",
        job: {
          id: "job_1",
          escrowId: 7n,
          asset: "TST",
          client: { stellarAddress: CLIENT },
          freelancer: { stellarAddress: FREELANCER },
        },
      }),
    );

    const res = await post("/dispute_1/resolve", ARBITRATOR, split);

    expect(res.status).toBe(200);
    expect(lastInvocation().args).toEqual([3n, 250n, 0n]);
    expect(h.attempt.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        clientShare: "2.5",
        clientShareBase: "250",
        freelancerShareBase: "0",
      }),
    });
  });

  it("rejects a job whose asset the registry does not know", async () => {
    h.dispute.findUnique.mockResolvedValue(
      disputeRow({
        onChainId: 3n,
        status: "RAISED",
        job: {
          id: "job_1",
          escrowId: 7n,
          asset: "NOPE",
          client: { stellarAddress: CLIENT },
          freelancer: { stellarAddress: FREELANCER },
        },
      }),
    );

    const res = await post("/dispute_1/resolve", ARBITRATOR, split);

    expect(res.status).toBe(400);
    const body = res.body as { error?: { message?: string } | string };
    expect(String(typeof body.error === "object" ? body.error?.message : body.error)).toMatch(/Unknown asset/);
    expect(builtTxs).toHaveLength(0);
    expect(h.dispute.update).not.toHaveBeenCalled();
    expect(h.attempt.create).not.toHaveBeenCalled();
  });

  it("refuses a non-arbitrator before it builds anything", async () => {
    h.dispute.findUnique.mockResolvedValue(disputeRow({ onChainId: 3n, status: "RAISED" }));

    const res = await post("/dispute_1/resolve", CLIENT, split);

    expect(res.status).toBe(403);
    expect(builtTxs).toHaveLength(0);
    expect(h.fetchOnChainDispute).not.toHaveBeenCalled();
    expect(h.attempt.create).not.toHaveBeenCalled();
  });

  it("rejects resolving a dispute that is no longer open locally", async () => {
    h.dispute.findUnique.mockResolvedValue(disputeRow({ onChainId: 3n, status: "RESOLVED" }));

    const res = await post("/dispute_1/resolve", ARBITRATOR, split);

    expect(res.status).toBe(409);
    expect(builtTxs).toHaveLength(0);
    expect(h.fetchOnChainDispute).not.toHaveBeenCalled();
    expect(h.attempt.create).not.toHaveBeenCalled();
  });

  it("rejects shares that do not equal the escrow remaining balance", async () => {
    h.dispute.findUnique.mockResolvedValue(disputeRow({ onChainId: 3n, status: "RAISED" }));

    const res = await post("/dispute_1/resolve", ARBITRATOR, {
      clientShare: 2.5,
      freelancerShare: 1,
    });

    expect(res.status).toBe(400);
    const body = res.body as { error?: { message?: string } | string };
    const message = String(typeof body.error === "object" ? body.error?.message : body.error);
    expect(message).toMatch(/remaining balance/);
    expect(message).toMatch(/2\.5 USDC/);
    expect(builtTxs).toHaveLength(0);
    expect(h.dispute.update).not.toHaveBeenCalled();
    expect(h.attempt.create).not.toHaveBeenCalled();
  });

  it("rejects negative or excessive-precision shares", async () => {
    h.dispute.findUnique.mockResolvedValue(disputeRow({ onChainId: 3n, status: "RAISED" }));

    const negative = await post("/dispute_1/resolve", ARBITRATOR, {
      clientShare: -1,
      freelancerShare: 0,
    });
    expect(negative.status).toBe(400);

    const precise = await post("/dispute_1/resolve", ARBITRATOR, {
      clientShare: 2.50000001,
      freelancerShare: 0,
    });
    expect(precise.status).toBe(400);
    const body = precise.body as { error?: { message?: string } | string };
    expect(String(typeof body.error === "object" ? body.error?.message : body.error)).toMatch(
      /decimal places/,
    );
    expect(builtTxs).toHaveLength(0);
    expect(h.attempt.create).not.toHaveBeenCalled();
  });

  it("rejects an on-chain dispute that is not found or already closed", async () => {
    h.dispute.findUnique.mockResolvedValue(disputeRow({ onChainId: 3n, status: "RAISED" }));

    h.fetchOnChainDispute.mockResolvedValueOnce(null);
    const missing = await post("/dispute_1/resolve", ARBITRATOR, split);
    expect(missing.status).toBe(409);

    h.fetchOnChainDispute.mockResolvedValueOnce(
      verifiedDispute({ status: "Resolved" }).dispute,
    );
    const closed = await post("/dispute_1/resolve", ARBITRATOR, split);
    expect(closed.status).toBe(409);
    expect(h.attempt.create).not.toHaveBeenCalled();
    expect(h.dispute.update).not.toHaveBeenCalled();
  });

  it("rejects an on-chain dispute that belongs to a different escrow", async () => {
    h.dispute.findUnique.mockResolvedValue(disputeRow({ onChainId: 3n, status: "RAISED" }));
    h.fetchOnChainDispute.mockResolvedValue(verifiedDispute({ escrowId: 8n }).dispute);

    const res = await post("/dispute_1/resolve", ARBITRATOR, split);

    expect(res.status).toBe(409);
    expect(builtTxs).toHaveLength(0);
    expect(h.attempt.create).not.toHaveBeenCalled();
  });

  it("reuses a pending attempt with the same intent and rejects a conflicting one", async () => {
    h.dispute.findUnique.mockResolvedValue(disputeRow({ onChainId: 3n, status: "RAISED" }));
    h.attempt.findFirst.mockResolvedValue(pendingAttempt());

    const same = await post("/dispute_1/resolve", ARBITRATOR, split);
    expect(same.status).toBe(200);
    expect(h.attempt.create).not.toHaveBeenCalled();

    h.attempt.findFirst.mockResolvedValue(
      pendingAttempt({ clientShareBase: "20000000", freelancerShareBase: "5000000" }),
    );
    const conflict = await post("/dispute_1/resolve", ARBITRATOR, split);
    expect(conflict.status).toBe(409);
    expect(builtTxs).toHaveLength(1);
    expect(h.dispute.update).not.toHaveBeenCalled();
  });

  it("replaces an expired pending attempt with a fresh one", async () => {
    h.dispute.findUnique.mockResolvedValue(disputeRow({ onChainId: 3n, status: "RAISED" }));
    h.attempt.findFirst.mockResolvedValue(
      pendingAttempt({
        clientShareBase: "1",
        freelancerShareBase: "1",
        createdAt: new Date(Date.now() - 60 * 60 * 1000),
      }),
    );

    const res = await post("/dispute_1/resolve", ARBITRATOR, split);

    expect(res.status).toBe(200);
    expect(h.attempt.update).toHaveBeenCalledWith({
      where: { id: "attempt_1" },
      data: expect.objectContaining({ status: "FAILED" }),
    });
    expect(h.attempt.create).toHaveBeenCalledTimes(1);
  });

  it("marks the attempt FAILED when building the transaction fails", async () => {
    h.dispute.findUnique.mockResolvedValue(disputeRow({ onChainId: 3n, status: "RAISED" }));
    h.simulateFailure = "HostError: Error(Contract, #3)";

    const res = await post("/dispute_1/resolve", ARBITRATOR, split);

    expect(res.status).toBe(400);
    expect(h.attempt.update).toHaveBeenCalledWith({
      where: { id: "attempt_1" },
      data: { status: "FAILED", failureReason: expect.any(String) },
    });
    expect(h.dispute.update).not.toHaveBeenCalled();
    expect(h.dispute.updateMany).not.toHaveBeenCalled();
  });

  it("replays the same response for a duplicate Idempotency-Key without creating two attempts", async () => {
    h.dispute.findUnique.mockResolvedValue(disputeRow({ onChainId: 3n, status: "RAISED" }));
    const headers = { "Idempotency-Key": "resolve-dispute-key-1" };

    const first = await post("/dispute_1/resolve", ARBITRATOR, split, headers);
    const second = await post("/dispute_1/resolve", ARBITRATOR, split, headers);

    expect(first.status).toBe(200);
    expect(first.headers.get("idempotent-replay")).toBeNull();
    expect(second.status).toBe(200);
    expect(second.headers.get("idempotent-replay")).toBe("true");
    expect(second.body).toEqual(first.body);
    expect(builtTxs).toHaveLength(1);
    expect(h.attempt.create).toHaveBeenCalledTimes(1);
  });

  it("rejects an Idempotency-Key reused with different shares with 422", async () => {
    h.dispute.findUnique.mockResolvedValue(disputeRow({ onChainId: 3n, status: "RAISED" }));
    const headers = { "Idempotency-Key": "resolve-dispute-key-2" };

    const first = await post("/dispute_1/resolve", ARBITRATOR, split, headers);
    const conflict = await post(
      "/dispute_1/resolve",
      ARBITRATOR,
      { clientShare: 1, freelancerShare: 1 },
      headers,
    );

    expect(first.status).toBe(200);
    expect(conflict.status).toBe(422);
    expect((conflict.body.error as { code?: string })?.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(builtTxs).toHaveLength(1);
    expect(h.attempt.create).toHaveBeenCalledTimes(1);
  });
});

describe("POST /api/disputes/:id/resolve/confirm", () => {
  const txHash = "resolution-tx-hash";
  const confirmedAt = new Date("2026-12-16T01:02:03.000Z");

  beforeEach(() => {
    h.attempt.findFirst.mockResolvedValue(pendingAttempt());
    h.verifyResolutionTransaction.mockResolvedValue({
      ok: true,
      txHash,
      confirmedAt,
    });
  });

  it("verifies the transaction and atomically marks the dispute RESOLVED", async () => {
    const raised = disputeRow({ onChainId: 3n, status: "RAISED" });
    const resolved = disputeRow({
      onChainId: 3n,
      status: "RESOLVED",
      clientShare: "2.5",
      freelancerShare: "0",
      resolvedAt: confirmedAt,
      resolvedTxHash: txHash,
      resolvedByAddress: ARBITRATOR,
    });
    h.dispute.findUnique
      .mockResolvedValueOnce(raised)
      .mockResolvedValueOnce(raised)
      .mockResolvedValueOnce(resolved);
    h.attempt.updateMany.mockResolvedValue({ count: 1 });
    h.dispute.updateMany.mockResolvedValue({ count: 1 });

    const res = await post("/dispute_1/resolve/confirm", ARBITRATOR, { txHash });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("RESOLVED");
    expect(res.body.resolvedTxHash).toBe(txHash);
    expect(res.body.resolvedByAddress).toBe(ARBITRATOR);
    expect(h.verifyResolutionTransaction).toHaveBeenCalledWith({
      txHash,
      disputeId: 3n,
      clientShare: 25_000_000n,
      freelancerShare: 0n,
    });
    expect(h.attempt.updateMany).toHaveBeenCalledWith({
      where: { id: "attempt_1", status: "PENDING" },
      data: {
        status: "CONFIRMED",
        txHash,
        confirmedAt,
        failureReason: null,
      },
    });
    expect(h.dispute.updateMany).toHaveBeenCalledWith({
      where: { id: "dispute_1", status: { in: ["RAISED", "UNDER_REVIEW"] } },
      data: {
        status: "RESOLVED",
        clientShare: "2.5",
        freelancerShare: "0",
        resolvedAt: confirmedAt,
        resolvedTxHash: txHash,
        resolvedByAddress: ARBITRATOR,
        onChainVerifiedAt: confirmedAt,
      },
    });
  });

  it("is idempotent for the same transaction hash", async () => {
    h.dispute.findUnique.mockResolvedValue(
      disputeRow({
        onChainId: 3n,
        status: "RESOLVED",
        resolvedTxHash: txHash,
        resolvedByAddress: ARBITRATOR,
      }),
    );

    const res = await post("/dispute_1/resolve/confirm", ARBITRATOR, { txHash });

    expect(res.status).toBe(200);
    expect(res.body.resolvedTxHash).toBe(txHash);
    expect(h.verifyResolutionTransaction).not.toHaveBeenCalled();
    expect(h.dispute.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a non-arbitrator before verifying anything", async () => {
    const res = await post("/dispute_1/resolve/confirm", CLIENT, { txHash });

    expect(res.status).toBe(403);
    expect(h.verifyResolutionTransaction).not.toHaveBeenCalled();
    expect(h.dispute.updateMany).not.toHaveBeenCalled();
  });

  it("requires a pending resolution attempt", async () => {
    h.dispute.findUnique.mockResolvedValue(disputeRow({ onChainId: 3n, status: "RAISED" }));
    h.attempt.findFirst.mockResolvedValue(null);

    const res = await post("/dispute_1/resolve/confirm", ARBITRATOR, { txHash });

    expect(res.status).toBe(409);
    expect(h.verifyResolutionTransaction).not.toHaveBeenCalled();
    expect(h.dispute.updateMany).not.toHaveBeenCalled();
  });

  it("does not mutate anything while the transaction is not confirmed", async () => {
    h.dispute.findUnique.mockResolvedValue(disputeRow({ onChainId: 3n, status: "RAISED" }));
    h.verifyResolutionTransaction.mockResolvedValue({
      ok: false,
      code: "NOT_FOUND",
      message: "Resolution transaction is not confirmed yet",
    });

    const res = await post("/dispute_1/resolve/confirm", ARBITRATOR, { txHash });

    expect(res.status).toBe(409);
    expect(h.attempt.update).not.toHaveBeenCalled();
    expect(h.attempt.updateMany).not.toHaveBeenCalled();
    expect(h.dispute.updateMany).not.toHaveBeenCalled();
  });

  it("marks the attempt FAILED when the transaction failed on-chain", async () => {
    h.dispute.findUnique.mockResolvedValue(disputeRow({ onChainId: 3n, status: "RAISED" }));
    h.verifyResolutionTransaction.mockResolvedValue({
      ok: false,
      code: "FAILED",
      message: "Resolution transaction failed on-chain",
    });

    const res = await post("/dispute_1/resolve/confirm", ARBITRATOR, { txHash });

    expect(res.status).toBe(409);
    expect(h.attempt.update).toHaveBeenCalledWith({
      where: { id: "attempt_1" },
      data: { status: "FAILED", failureReason: "Resolution transaction failed on-chain" },
    });
    expect(h.dispute.updateMany).not.toHaveBeenCalled();
  });

  it("rejects a mismatched transaction without touching the dispute", async () => {
    h.dispute.findUnique.mockResolvedValue(disputeRow({ onChainId: 3n, status: "RAISED" }));
    h.verifyResolutionTransaction.mockResolvedValue({
      ok: false,
      code: "MISMATCH",
      message: "Transaction split does not match the pending resolution attempt",
    });

    const res = await post("/dispute_1/resolve/confirm", ARBITRATOR, { txHash });

    expect(res.status).toBe(409);
    expect(h.attempt.update).toHaveBeenCalledWith({
      where: { id: "attempt_1" },
      data: {
        status: "REJECTED",
        failureReason: "Transaction split does not match the pending resolution attempt",
      },
    });
    expect(h.attempt.updateMany).not.toHaveBeenCalled();
    expect(h.dispute.updateMany).not.toHaveBeenCalled();
  });

  it("aborts the transaction when the attempt is no longer pending", async () => {
    const raised = disputeRow({ onChainId: 3n, status: "RAISED" });
    h.dispute.findUnique
      .mockResolvedValueOnce(raised)
      .mockResolvedValueOnce(raised);
    h.attempt.updateMany.mockResolvedValue({ count: 0 });

    const res = await post("/dispute_1/resolve/confirm", ARBITRATOR, { txHash });

    expect(res.status).toBe(409);
    expect(h.dispute.updateMany).not.toHaveBeenCalled();
  });

});

describe("POST /api/disputes/:id/approve", () => {
  const split = { clientShare: 2.5, freelancerShare: 0 };

  it("builds approve with the caller as the arbitrator and the split in base units", async () => {
    h.dispute.findUnique.mockResolvedValue(disputeRow({ onChainId: 3n, status: "RAISED" }));

    const res = await post("/dispute_1/approve", ARBITRATOR, split);

    expect(res.status).toBe(200);
    expect(res.body.xdr).toBe("assembled-xdr");
    expect(lastInvocation()).toEqual({
      contract: DISPUTE_CONTRACT,
      name: "approve",
      args: [3n, ARBITRATOR, 25_000_000n, 0n],
    });
    // A single vote changes nothing in the DB.
    expect(h.dispute.update).not.toHaveBeenCalled();
  });

  it("refuses a non-panel caller before it builds anything", async () => {
    h.dispute.findUnique.mockResolvedValue(disputeRow({ onChainId: 3n }));

    const res = await post("/dispute_1/approve", CLIENT, split);

    expect(res.status).toBe(403);
    expect(builtTxs).toHaveLength(0);
  });

  it("refuses while the dispute has no on-chain id", async () => {
    h.dispute.findUnique.mockResolvedValue(disputeRow());

    const res = await post("/dispute_1/approve", ARBITRATOR, split);

    expect(res.status).toBe(409);
    expect(builtTxs).toHaveLength(0);
  });

  it("refuses a dispute that is already closed", async () => {
    h.dispute.findUnique.mockResolvedValue(disputeRow({ onChainId: 3n, status: "RESOLVED" }));

    const res = await post("/dispute_1/approve", ARBITRATOR, split);

    expect(res.status).toBe(409);
    expect(builtTxs).toHaveLength(0);
  });

  it("rejects a negative share with 400", async () => {
    const res = await post("/dispute_1/approve", ARBITRATOR, {
      clientShare: -1,
      freelancerShare: 0,
    });

    expect(res.status).toBe(400);
    expect(builtTxs).toHaveLength(0);
  });
});

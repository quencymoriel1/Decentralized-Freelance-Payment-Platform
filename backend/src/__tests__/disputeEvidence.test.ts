/* eslint-disable @typescript-eslint/no-explicit-any -- Prisma mocks and response bodies in this test are intentionally loosely typed */
/**
 * disputeEvidence.test.ts
 *
 * Issue #78: each party may attach notes and files to a dispute before
 * arbitration, and the panel can read them. The panel is the set of addresses
 * in `ARBITRATOR_ADDRESSES`; everyone else who is not a party is refused.
 *
 * `prisma` is stubbed, so these pin the route rules (who may write, when the
 * record is still open, who may read) and the writes the route issues. The
 * validation tests below call `evidenceSchema` directly.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { Keypair } from "@stellar/stellar-sdk";
import { SignJWT } from "jose";
import { config } from "../config";
import {
  evidenceSchema,
  EVIDENCE_LIMITS,
  MAX_EVIDENCE_FILE_BYTES,
  MAX_EVIDENCE_ITEMS_PER_DISPUTE,
  MAX_EVIDENCE_TOTAL_BYTES,
} from "../routes/disputes";

const CLIENT = Keypair.random().publicKey();
const FREELANCER = Keypair.random().publicKey();
const STRANGER = Keypair.random().publicKey();
const ARBITRATOR = Keypair.random().publicKey();

const db = vi.hoisted(() => {
  const dbMock: Record<string, any> = {
    dispute: { findUnique: vi.fn(), findFirst: vi.fn() },
    disputeApproval: { findMany: vi.fn() },
    disputeEvidence: {
      create: vi.fn(),
      findMany: vi.fn(),
      findFirst: vi.fn(),
      count: vi.fn(),
      aggregate: vi.fn(),
    },
    user: { findUnique: vi.fn() },
    $executeRaw: vi.fn(),
  };
  dbMock.$transaction = vi.fn(async (cb: (tx: typeof dbMock) => unknown) => cb(dbMock));
  return dbMock;
});

vi.mock("../db", () => ({ prisma: db }));

const disputeConfig = vi.hoisted(() => ({
  fetchDisputeConsensusConfig: vi.fn(),
  fetchDisputeEconomics: vi.fn(),
}));

vi.mock("../lib/disputeConfig", () => disputeConfig);

let baseUrl: string;
let server: Server;

beforeAll(async () => {
  const { disputesRouter } = await import("../routes/disputes");
  const { errorHandler } = await import("../middleware/errorHandler");

  const app = express();
  app.use(express.json({ limit: "10mb" }));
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
  db.dispute.findUnique.mockReset();
  db.dispute.findFirst.mockReset();
  db.disputeApproval.findMany.mockReset();
  db.disputeEvidence.create.mockReset();
  db.disputeEvidence.findMany.mockReset();
  db.disputeEvidence.findFirst.mockReset();
  db.disputeEvidence.count.mockReset();
  db.disputeEvidence.aggregate.mockReset();
  db.$executeRaw.mockReset();
  db.$executeRaw.mockResolvedValue(0);
  db.$transaction.mockReset();
  db.$transaction.mockImplementation(async (cb: (tx: typeof db) => unknown) => cb(db));
  db.user.findUnique.mockReset();
  disputeConfig.fetchDisputeConsensusConfig.mockReset();
  disputeConfig.fetchDisputeEconomics.mockReset();
  db.disputeEvidence.count.mockResolvedValue(0);
  db.disputeEvidence.aggregate.mockResolvedValue({ _sum: { fileSize: 0 } });
  db.disputeApproval.findMany.mockResolvedValue([]);
  // `requireAuth` asks for the session; the evidence writer asks for the user's
  // id. Distinguish the two by the `select` shape.
  db.user.findUnique.mockImplementation(
    ({ where, select }: { where: { stellarAddress: string }; select?: { sessions?: unknown } }) =>
      Promise.resolve(
        select?.sessions
          ? { id: `auth_${where.stellarAddress}`, sessions: [] }
          : { id: `user_${where.stellarAddress}` },
      ),
  );
  db.disputeEvidence.findMany.mockResolvedValue([]);
  // Keep the panel empty unless a test opts in.
  config.ARBITRATOR_ADDRESSES = "";
});

async function tokenFor(address: string): Promise<string> {
  return new SignJWT({ sub: address })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(process.env.JWT_SECRET));
}

async function request(
  method: "GET" | "POST",
  path: string,
  address: string,
  body?: unknown,
) {
  const res = await fetch(`${baseUrl}/api/disputes${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${await tokenFor(address)}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as any) : null };
}

/** A RAISED, on-chain dispute between CLIENT and FREELANCER. */
function dispute(overrides: Record<string, unknown> = {}) {
  return {
    id: "dispute_1",
    jobId: "job_1",
    onChainId: 3n,
    raisedByAddress: CLIENT,
    reason: "The delivered work does not match the brief",
    status: "RAISED",
    clientShare: null,
    freelancerShare: null,
    resolvedAt: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    job: {
      id: "job_1",
      client: { id: "client_user", stellarAddress: CLIENT },
      freelancer: { id: "freelancer_user", stellarAddress: FREELANCER },
    },
    ...overrides,
  };
}

function evidenceRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "evidence_1",
    disputeId: "dispute_1",
    note: "Here is the scope document",
    fileName: null,
    fileUrl: null,
    fileSize: null,
    fileType: null,
    checksum: null,
    createdAt: "2026-01-02T00:00:00.000Z",
    author: { stellarAddress: CLIENT, displayName: null },
    ...overrides,
  };
}

function pdfDataUrl() {
  return `data:application/pdf;base64,${Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n").toString("base64")}`;
}

describe("evidenceSchema", () => {
  it("accepts a note, an attachment, or both", () => {
    expect(evidenceSchema.safeParse({ note: "Scope was signed" }).success).toBe(true);
    expect(
      evidenceSchema.safeParse({
        fileName: "scope.pdf",
        fileUrl: "https://example.com/scope.pdf",
        fileSize: 1024,
        fileType: "application/pdf",
      }).success,
    ).toBe(true);
    expect(
      evidenceSchema.safeParse({
        note: "See attached",
        fileName: "scope.pdf",
        fileUrl: "https://example.com/scope.pdf",
        fileType: "application/pdf",
      }).success,
    ).toBe(true);
  });

  it("accepts an inline allowlisted PDF data URL produced by the browser file picker", () => {
    expect(
      evidenceSchema.safeParse({ fileName: "scope.pdf", fileUrl: pdfDataUrl() }).success,
    ).toBe(true);
  });

  it("accepts an inline plain-text attachment with its declared MIME type", () => {
    const dataUrl = `data:text/plain;base64,${Buffer.from("hello").toString("base64")}`;
    expect(
      evidenceSchema.safeParse({
        fileName: "note.txt",
        fileUrl: dataUrl,
        fileSize: 5,
        fileType: "text/plain",
      }).success,
    ).toBe(true);
  });

  it("refuses an empty submission", () => {
    const parsed = evidenceSchema.safeParse({});
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues[0]?.message).toMatch(/note or a file attachment/);
    }
  });

  it("requires fileName and fileUrl together", () => {
    expect(
      evidenceSchema.safeParse({ fileName: "scope.pdf" }).success,
    ).toBe(false);
    expect(
      evidenceSchema.safeParse({ fileUrl: "https://example.com/scope.pdf" }).success,
    ).toBe(false);
  });

  it("refuses a non-http(s), non-data scheme", () => {
    expect(
      evidenceSchema.safeParse({
        fileName: "payload.sh",
        fileUrl: "ftp://example.com/payload.sh",
      }).success,
    ).toBe(false);
  });

  it("caps the attachment size the client may claim", () => {
    expect(
      evidenceSchema.safeParse({
        fileName: "huge.pdf",
        fileUrl: "https://example.com/huge.pdf",
        fileSize: MAX_EVIDENCE_FILE_BYTES + 1,
        fileType: "application/pdf",
      }).success,
    ).toBe(false);
  });

  it("rejects active or unsupported MIME types in data URLs (#516)", () => {
    for (const [mime, bytes] of [
      ["text/html", "<script>alert(1)</script>"],
      ["image/svg+xml", '<svg onload="alert(1)"></svg>'],
      ["application/javascript", "alert(1)"],
      ["application/zip", "PK\x03\x04"],
    ] as const) {
      const fileUrl = `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
      const parsed = evidenceSchema.safeParse({
        fileName: "evil",
        fileUrl,
        fileType: mime,
      });
      expect(parsed.success, mime).toBe(false);
    }
  });

  it("rejects data URLs whose bytes do not match the declared MIME type", () => {
    const fakePdf = `data:application/pdf;base64,${Buffer.from("hello").toString("base64")}`;
    const parsed = evidenceSchema.safeParse({
      fileName: "fake.pdf",
      fileUrl: fakePdf,
      fileSize: 5,
      fileType: "application/pdf",
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.some((issue) => /content does not match/.test(issue.message))).toBe(
        true,
      );
    }
  });

  it("rejects malformed or non-canonical base64 data URLs", () => {
    for (const payload of ["***", "aGVsbG8", "A".repeat(63), "not base64!!"]) {
      expect(
        evidenceSchema.safeParse({
          fileName: "bad.pdf",
          fileUrl: `data:application/pdf;base64,${payload}`,
        }).success,
        payload,
      ).toBe(false);
    }
  });

  it("rejects a declared fileType that disagrees with the data URL MIME type", () => {
    expect(
      evidenceSchema.safeParse({
        fileName: "scope.pdf",
        fileUrl: pdfDataUrl(),
        fileType: "image/png",
      }).success,
    ).toBe(false);
  });

  it("rejects a data URL whose declared fileSize does not match the decoded bytes", () => {
    expect(
      evidenceSchema.safeParse({
        fileName: "scope.pdf",
        fileUrl: pdfDataUrl(),
        fileSize: 999999,
        fileType: "application/pdf",
      }).success,
    ).toBe(false);
  });

  it("rejects non-HTTPS, local, private, credentialed, or non-default-port remote URLs", () => {
    const badUrls = [
      "http://example.com/scope.pdf",
      "https://localhost/scope.pdf",
      "https://127.0.0.1/scope.pdf",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/scope.pdf",
      "https://10.0.0.5/scope.pdf",
      "https://user:pass@example.com/scope.pdf",
      "https://example.com:8443/scope.pdf",
      "https://printer.local/scope.pdf",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://intranet/scope.pdf",
    ];
    for (const fileUrl of badUrls) {
      expect(
        evidenceSchema.safeParse({
          fileName: "scope.pdf",
          fileUrl,
          fileType: "application/pdf",
        }).success,
        fileUrl,
      ).toBe(false);
    }
  });

  it("requires an allowlisted fileType for remote attachments", () => {
    expect(
      evidenceSchema.safeParse({
        fileName: "scope.pdf",
        fileUrl: "https://example.com/scope.pdf",
      }).success,
    ).toBe(false);
    expect(
      evidenceSchema.safeParse({
        fileName: "scope.zip",
        fileUrl: "https://example.com/scope.zip",
        fileType: "application/zip",
      }).success,
    ).toBe(false);
  });

  it("rejects unsafe attachment file names", () => {
    expect(
      evidenceSchema.safeParse({
        fileName: "../scope.pdf",
        fileUrl: "https://example.com/scope.pdf",
        fileType: "application/pdf",
      }).success,
    ).toBe(false);
  });
});

describe("POST /api/disputes/:id/evidence", () => {
  it("requires a token", async () => {
    const res = await fetch(`${baseUrl}/api/disputes/dispute_1/evidence`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ note: "note" }),
    });

    expect(res.status).toBe(401);
    expect(db.disputeEvidence.create).not.toHaveBeenCalled();
  });

  it("404s an unknown dispute", async () => {
    db.dispute.findUnique.mockResolvedValue(null);

    const res = await request("POST", "/dispute_missing/evidence", CLIENT, { note: "note" });

    expect(res.status).toBe(404);
  });

  it("403s a wallet that is not a party to the job", async () => {
    db.dispute.findUnique.mockResolvedValue(dispute());

    const res = await request("POST", "/dispute_1/evidence", STRANGER, { note: "note" });

    expect(res.status).toBe(403);
    expect(res.body.error.message).toBe("Not a participant of this job");
    expect(db.disputeEvidence.create).not.toHaveBeenCalled();
  });

  it("refuses evidence for a dispute that is not on-chain yet", async () => {
    db.dispute.findUnique.mockResolvedValue(dispute({ onChainId: null, status: "PENDING" }));

    const res = await request("POST", "/dispute_1/evidence", CLIENT, { note: "note" });

    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/not on-chain yet/);
    expect(db.disputeEvidence.create).not.toHaveBeenCalled();
  });

  it("closes the record once arbitration is under way", async () => {
    db.dispute.findUnique.mockResolvedValue(dispute({ status: "UNDER_REVIEW" }));

    const res = await request("POST", "/dispute_1/evidence", CLIENT, { note: "late note" });

    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe("Evidence can only be added before arbitration");
    expect(db.disputeEvidence.create).not.toHaveBeenCalled();
  });

  it("lets the client attach a note before arbitration", async () => {
    db.dispute.findUnique.mockResolvedValue(dispute());
    db.disputeEvidence.create.mockResolvedValue(evidenceRow());

    const res = await request("POST", "/dispute_1/evidence", CLIENT, {
      note: "Here is the scope document",
    });

    expect(res.status).toBe(201);
    expect(res.body.evidence.note).toBe("Here is the scope document");
    expect(res.body.usage).toEqual({ items: 1, totalBytes: 0 });
    expect(res.body.limits).toEqual(EVIDENCE_LIMITS);
    expect(db.disputeEvidence.create).toHaveBeenCalledWith({
      data: {
        disputeId: "dispute_1",
        authorId: `user_${CLIENT}`,
        note: "Here is the scope document",
        fileName: null,
        fileUrl: null,
        fileSize: null,
        fileType: null,
        checksum: null,
      },
      include: { author: { select: { stellarAddress: true, displayName: true } } },
    });
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
    expect(db.disputeEvidence.count).toHaveBeenCalledWith({
      where: { disputeId: "dispute_1" },
    });
  });

  it("lets the freelancer attach an allowlisted file and stores its normalized type", async () => {
    db.dispute.findUnique.mockResolvedValue(dispute());
    db.disputeEvidence.create.mockResolvedValue(
      evidenceRow({
        note: null,
        fileName: "handoff.pdf",
        fileUrl: "https://example.com/handoff.pdf",
        fileType: "application/pdf",
        author: { stellarAddress: FREELANCER },
      }),
    );

    const res = await request("POST", "/dispute_1/evidence", FREELANCER, {
      fileName: "handoff.pdf",
      fileUrl: "https://example.com/handoff.pdf",
      fileSize: 2048,
      fileType: "Application/PDF",
    });

    expect(res.status).toBe(201);
    expect(res.body.evidence.fileUrl).toBe("https://example.com/handoff.pdf");
    expect(db.disputeEvidence.create.mock.calls[0][0].data).toMatchObject({
      authorId: `user_${FREELANCER}`,
      note: null,
      fileName: "handoff.pdf",
      fileUrl: "https://example.com/handoff.pdf",
      fileSize: 2048,
      fileType: "application/pdf",
    });
  });

  it("stores the data URL MIME type when the client omits fileType", async () => {
    db.dispute.findUnique.mockResolvedValue(dispute());
    db.disputeEvidence.create.mockResolvedValue(
      evidenceRow({ note: null, fileName: "scope.pdf", fileType: "application/pdf" }),
    );

    const res = await request("POST", "/dispute_1/evidence", CLIENT, {
      fileName: "scope.pdf",
      fileUrl: pdfDataUrl(),
    });

    expect(res.status).toBe(201);
    expect(db.disputeEvidence.create.mock.calls[0][0].data.fileType).toBe("application/pdf");
  });

  it.each([
    [
      "disallowed MIME type",
      {
        fileName: "evil.html",
        fileUrl: `data:text/html;base64,${Buffer.from("<script>alert(1)</script>").toString("base64")}`,
        fileType: "text/html",
      },
    ],
    [
      "MIME/magic mismatch",
      {
        fileName: "fake.pdf",
        fileUrl: `data:application/pdf;base64,${Buffer.from("not a pdf").toString("base64")}`,
        fileType: "application/pdf",
      },
    ],
    [
      "malformed base64",
      { fileName: "bad.pdf", fileUrl: "data:application/pdf;base64,not base64!!" },
    ],
    [
      "local network URL",
      {
        fileName: "secret.pdf",
        fileUrl: "https://127.0.0.1/secret.pdf",
        fileType: "application/pdf",
      },
    ],
    [
      "credentials in URL",
      {
        fileName: "secret.pdf",
        fileUrl: "https://user:pass@example.com/secret.pdf",
        fileType: "application/pdf",
      },
    ],
  ])("rejects a %s before creating evidence (#516)", async (_label, body) => {
    db.dispute.findUnique.mockResolvedValue(dispute());

    const res = await request("POST", "/dispute_1/evidence", CLIENT, body);

    expect(res.status).toBe(400);
    expect(db.disputeEvidence.create).not.toHaveBeenCalled();
  });

  it("rejects a submission with neither a note nor an attachment", async () => {
    db.dispute.findUnique.mockResolvedValue(dispute());

    const res = await request("POST", "/dispute_1/evidence", CLIENT, {});

    expect(res.status).toBe(400);
    expect(db.disputeEvidence.create).not.toHaveBeenCalled();
  });
});

describe("GET /api/disputes/:id/evidence", () => {
  it("403s a wallet that is neither a party nor an arbitrator", async () => {
    db.dispute.findUnique.mockResolvedValue(dispute());

    const res = await request("GET", "/dispute_1/evidence", STRANGER);

    expect(res.status).toBe(403);
    expect(db.disputeEvidence.findMany).not.toHaveBeenCalled();
  });

  it("lets a party read the evidence, oldest first", async () => {
    db.dispute.findUnique.mockResolvedValue(dispute());
    db.disputeEvidence.findMany.mockResolvedValue([evidenceRow()]);

    const res = await request("GET", "/dispute_1/evidence", CLIENT);

    expect(res.status).toBe(200);
    expect(res.body.evidence).toHaveLength(1);
    expect(res.body.evidence[0].note).toBe("Here is the scope document");
    expect(res.body.pageInfo).toEqual({ limit: 20, hasMore: false, nextCursor: null });
    expect(res.body.limits).toEqual(EVIDENCE_LIMITS);
    expect(res.body.usage).toEqual({ items: 0, totalBytes: 0 });
    expect(db.disputeEvidence.findMany).toHaveBeenCalledWith({
      where: { disputeId: "dispute_1" },
      include: { author: { select: { stellarAddress: true, displayName: true } } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: 21,
    });
  });

  it("lets a configured arbitrator read the evidence", async () => {
    config.ARBITRATOR_ADDRESSES = ARBITRATOR;
    db.dispute.findUnique.mockResolvedValue(dispute());
    db.disputeEvidence.findMany.mockResolvedValue([evidenceRow()]);

    const res = await request("GET", "/dispute_1/evidence", ARBITRATOR);

    expect(res.status).toBe(200);
    expect(res.body.evidence[0].author.stellarAddress).toBe(CLIENT);
  });

  it("fails closed when no arbitrator is configured", async () => {
    config.ARBITRATOR_ADDRESSES = "";
    db.dispute.findUnique.mockResolvedValue(dispute());

    const res = await request("GET", "/dispute_1/evidence", ARBITRATOR);

    expect(res.status).toBe(403);
  });

  it("hides evidence for a dispute that never reached the chain", async () => {
    db.dispute.findUnique.mockResolvedValue(dispute({ onChainId: null, status: "PENDING" }));

    const res = await request("GET", "/dispute_1/evidence", CLIENT);

    expect(res.status).toBe(404);
    expect(db.disputeEvidence.findMany).not.toHaveBeenCalled();
  });
});
describe("evidence quotas (#517)", () => {
  it("rejects a 31st item with a typed 409 inside the transaction", async () => {
    db.dispute.findUnique.mockResolvedValue(dispute());
    db.disputeEvidence.count.mockResolvedValue(MAX_EVIDENCE_ITEMS_PER_DISPUTE);

    const res = await request("POST", "/dispute_1/evidence", CLIENT, { note: "one too many" });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("EVIDENCE_COUNT_LIMIT");
    expect(res.body.error.details?.[0]?.field).toBe("items");
    expect(db.disputeEvidence.create).not.toHaveBeenCalled();
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("rejects an upload that would exceed the aggregate byte quota", async () => {
    db.dispute.findUnique.mockResolvedValue(dispute());
    db.disputeEvidence.aggregate.mockResolvedValue({
      _sum: { fileSize: MAX_EVIDENCE_TOTAL_BYTES - 10 },
    });

    const res = await request("POST", "/dispute_1/evidence", FREELANCER, {
      fileName: "handoff.pdf",
      fileUrl: "https://example.com/handoff.pdf",
      fileSize: 20,
      fileType: "application/pdf",
    });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("EVIDENCE_BYTES_LIMIT");
    expect(res.body.error.details?.[0]?.field).toBe("totalBytes");
    expect(db.disputeEvidence.create).not.toHaveBeenCalled();
  });

  it("allows an upload that exactly fills the remaining aggregate quota", async () => {
    db.dispute.findUnique.mockResolvedValue(dispute());
    db.disputeEvidence.aggregate.mockResolvedValue({
      _sum: { fileSize: MAX_EVIDENCE_TOTAL_BYTES - 20 },
    });
    db.disputeEvidence.create.mockResolvedValue(
      evidenceRow({ fileSize: 20, fileName: "fill.bin", fileUrl: "https://example.com/fill.bin" }),
    );

    const res = await request("POST", "/dispute_1/evidence", FREELANCER, {
      fileName: "fill.pdf",
      fileUrl: "https://example.com/fill.pdf",
      fileSize: 20,
      fileType: "application/pdf",
    });

    expect(res.status).toBe(201);
    expect(res.body.usage).toEqual({
      items: 1,
      totalBytes: MAX_EVIDENCE_TOTAL_BYTES,
    });
  });

  it("rejects an inline attachment larger than the per-item byte limit with 413", async () => {
    db.dispute.findUnique.mockResolvedValue(dispute());
    const oversized = Buffer.alloc(MAX_EVIDENCE_FILE_BYTES + 1000, 1).toString("base64");

    const res = await request("POST", "/dispute_1/evidence", CLIENT, {
      fileName: "huge.bin",
      fileUrl: `data:application/octet-stream;base64,${oversized}`,
    });

    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe("EVIDENCE_ITEM_TOO_LARGE");
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.disputeEvidence.create).not.toHaveBeenCalled();
  });

  it("acquires the advisory lock before checking quotas for concurrent uploads", async () => {
    db.dispute.findUnique.mockResolvedValue(dispute());
    db.disputeEvidence.create.mockResolvedValue(evidenceRow());

    const [first, second] = await Promise.all([
      request("POST", "/dispute_1/evidence", CLIENT, { note: "first" }),
      request("POST", "/dispute_1/evidence", CLIENT, { note: "second" }),
    ]);

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(db.$executeRaw).toHaveBeenCalledTimes(2);
    const lockCall = db.$executeRaw.mock.invocationCallOrder[0];
    const countCall = db.disputeEvidence.count.mock.invocationCallOrder[0];
    const createCall = db.disputeEvidence.create.mock.invocationCallOrder[0];
    expect(lockCall).toBeLessThan(countCall);
    expect(countCall).toBeLessThan(createCall);
  });
});

describe("evidence pagination and bounded metadata (#517)", () => {
  function rowAt(id: string, createdAt: string, overrides: Record<string, unknown> = {}) {
    return evidenceRow({ id, createdAt, ...overrides });
  }

  it("returns a cursor page and strips inline data URLs from metadata", async () => {
    db.dispute.findUnique.mockResolvedValue(dispute());
    db.disputeEvidence.findMany.mockResolvedValue([
      rowAt("evidence_1", "2026-01-02T00:00:00.000Z", {
        fileName: "secret.txt",
        fileUrl: "data:text/plain;base64,aGVsbG8=",
        fileSize: 5,
        checksum: "abc123",
      }),
      rowAt("evidence_2", "2026-01-03T00:00:00.000Z"),
      rowAt("evidence_3", "2026-01-04T00:00:00.000Z"),
    ]);
    db.disputeEvidence.count.mockResolvedValue(3);
    db.disputeEvidence.aggregate.mockResolvedValue({ _sum: { fileSize: 5 } });

    const res = await request("GET", "/dispute_1/evidence?limit=2", CLIENT);

    expect(res.status).toBe(200);
    expect(res.body.evidence).toHaveLength(2);
    expect(res.body.evidence[0]).toMatchObject({
      id: "evidence_1",
      fileUrl: null,
      hasInlineContent: true,
      checksum: "abc123",
      contentUrl: "/api/disputes/dispute_1/evidence/evidence_1/content",
    });
    expect(JSON.stringify(res.body)).not.toContain("data:text/plain");
    expect(res.body.pageInfo.hasMore).toBe(true);
    expect(res.body.pageInfo.limit).toBe(2);
    expect(typeof res.body.pageInfo.nextCursor).toBe("string");
    expect(res.body.usage).toEqual({ items: 3, totalBytes: 5 });
    expect(db.disputeEvidence.findMany).toHaveBeenCalledWith({
      where: { disputeId: "dispute_1" },
      include: { author: { select: { stellarAddress: true, displayName: true } } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: 3,
    });
  });

  it("passes the cursor to Prisma with skip 1 and returns the final page", async () => {
    db.dispute.findUnique.mockResolvedValue(dispute());
    db.disputeEvidence.findMany.mockResolvedValueOnce([
      rowAt("evidence_1", "2026-01-02T00:00:00.000Z"),
      rowAt("evidence_2", "2026-01-03T00:00:00.000Z"),
    ]);
    const first = await request("GET", "/dispute_1/evidence?limit=1", CLIENT);
    const cursor = first.body.pageInfo.nextCursor as string;
    expect(cursor).toBeTruthy();

    db.disputeEvidence.findMany.mockResolvedValueOnce([
      rowAt("evidence_2", "2026-01-03T00:00:00.000Z"),
    ]);
    const second = await request(
      "GET",
      `/dispute_1/evidence?limit=1&cursor=${encodeURIComponent(cursor)}`,
      CLIENT,
    );

    expect(second.status).toBe(200);
    expect(second.body.evidence).toHaveLength(1);
    expect(second.body.pageInfo).toEqual({ limit: 1, hasMore: false, nextCursor: null });
    expect(db.disputeEvidence.findMany).toHaveBeenLastCalledWith({
      where: { disputeId: "dispute_1" },
      include: { author: { select: { stellarAddress: true, displayName: true } } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: 2,
      cursor: { id: "evidence_1" },
      skip: 1,
    });
  });

  it("rejects invalid cursors and out-of-range page sizes", async () => {
    db.dispute.findUnique.mockResolvedValue(dispute());

    const badCursor = await request("GET", "/dispute_1/evidence?cursor=not-a-cursor", CLIENT);
    expect(badCursor.status).toBe(400);
    expect(badCursor.body.error.code).toBe("INVALID_CURSOR");

    const badLimit = await request("GET", "/dispute_1/evidence?limit=500", CLIENT);
    expect(badLimit.status).toBe(400);
    expect(badLimit.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("serves inline attachment bytes only through the authorized content endpoint", async () => {
    db.dispute.findUnique.mockResolvedValue(dispute());
    db.disputeEvidence.findFirst.mockResolvedValue({
      id: "evidence_1",
      fileName: "proof.txt",
      fileType: "text/plain",
      fileUrl: "data:text/plain;base64,aGVsbG8=",
    });

    const res = await fetch(`${baseUrl}/api/disputes/dispute_1/evidence/evidence_1/content`, {
      headers: { Authorization: `Bearer ${await tokenFor(CLIENT)}` },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(await res.text()).toBe("hello");
    expect(db.disputeEvidence.findFirst).toHaveBeenCalledWith({
      where: { id: "evidence_1", disputeId: "dispute_1" },
      select: { id: true, fileUrl: true, fileType: true, fileName: true },
    });
  });

  it("404s content for a non-inline attachment", async () => {
    db.dispute.findUnique.mockResolvedValue(dispute());
    db.disputeEvidence.findFirst.mockResolvedValue({
      id: "evidence_1",
      fileName: "proof.txt",
      fileType: "text/plain",
      fileUrl: "https://example.com/proof.txt",
    });

    const res = await request("GET", "/dispute_1/evidence/evidence_1/content", CLIENT);

    expect(res.status).toBe(404);
  });
});

describe("dispute approvals and economics (#519, #520)", () => {
  it("returns persisted approvals with active-panel validity", async () => {
    db.dispute.findFirst.mockResolvedValue({ id: "dispute_1", onChainId: 3n });
    disputeConfig.fetchDisputeConsensusConfig.mockResolvedValue({
      panelVersion: 2,
      threshold: 2,
      panel: ["GARB1", "GARB2", "GARB3"],
    });
    db.disputeApproval.findMany.mockResolvedValue([
      {
        id: "approval_2",
        panelVersion: 2,
        arbitrator: "GARB2",
        clientShare: { toString: () => "60" },
        freelancerShare: { toString: () => "40" },
        txHash: "TX2",
        ledger: 42n,
        eventId: "event_2",
        approvedAt: new Date("2026-01-03T00:00:00.000Z"),
      },
      {
        id: "approval_1",
        panelVersion: 1,
        arbitrator: "GARB1",
        clientShare: { toString: () => "50" },
        freelancerShare: { toString: () => "50" },
        txHash: null,
        ledger: 40n,
        eventId: "event_1",
        approvedAt: new Date("2026-01-02T00:00:00.000Z"),
      },
    ]);

    const res = await fetch(`${baseUrl}/api/disputes/dispute_1/approvals`);
    const body = (await res.json()) as any;

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      disputeId: "dispute_1",
      onChainId: "3",
      panelVersion: 2,
      threshold: 2,
      panel: ["GARB1", "GARB2", "GARB3"],
    });
    expect(body.approvals).toHaveLength(2);
    expect(body.approvals[0]).toMatchObject({
      id: "approval_2",
      panelVersion: 2,
      clientShare: "60",
      freelancerShare: "40",
      ledger: 42,
      validForActivePanel: true,
    });
    expect(body.approvals[1]).toMatchObject({
      id: "approval_1",
      panelVersion: 1,
      validForActivePanel: false,
    });
  });

  it("fails closed with 502 when panel consensus cannot be read", async () => {
    db.dispute.findFirst.mockResolvedValue({ id: "dispute_1", onChainId: 3n });
    disputeConfig.fetchDisputeConsensusConfig.mockRejectedValue(new Error("rpc down"));

    const res = await request("GET", "/dispute_1/approvals", CLIENT);

    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe("PANEL_READ_FAILED");
    expect(db.disputeApproval.findMany).not.toHaveBeenCalled();
  });

  it("404s approvals for a dispute without an on-chain id", async () => {
    db.dispute.findFirst.mockResolvedValue(null);
    const res = await request("GET", "/dispute_missing/approvals", CLIENT);
    expect(res.status).toBe(404);
  });

  it("returns configured dispute economics and fails closed on RPC error", async () => {
    disputeConfig.fetchDisputeEconomics.mockResolvedValue({
      bondAmount: "500",
      maxActiveDisputesPerAddress: 3,
    });
    const ok = await fetch(`${baseUrl}/api/disputes/economics`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      bondAmount: "500",
      maxActiveDisputesPerAddress: 3,
      asset: "base units of the job escrow token",
    });

    disputeConfig.fetchDisputeEconomics.mockRejectedValue(new Error("rpc down"));
    const failed = await fetch(`${baseUrl}/api/disputes/economics`);
    expect(failed.status).toBe(502);
    expect(((await failed.json()) as any).error.code).toBe("ESCROW_ECONOMICS_READ_FAILED");
  });
});

import { describe, expect, it, vi } from "vitest";
import {
  cleanupExpiredAuthRows,
  startCleanupJob,
  DEFAULT_WEBHOOK_SUCCESS_RETENTION_DAYS,
  DEFAULT_WEBHOOK_DEAD_LETTER_RETENTION_DAYS,
  type CleanupStores,
} from "../lib/cleanup";

type Row = Record<string, any>;

function matchesWhere(row: Row, where: Record<string, any>): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (condition && typeof condition === "object" && "lt" in condition) {
      if (row[key] === null || row[key] === undefined) return false;
      return new Date(row[key]).getTime() < new Date(condition.lt).getTime();
    }
    return row[key] === condition;
  });
}

function fakeStore(initial: Row[], keyField: "id" | "address" = "id") {
  let rows = initial.map((row) => ({ ...row }));
  const store = {
    findMany: vi.fn(async ({ where, take }: { where: Record<string, any>; take: number }) => {
      const matched = rows
        .filter((row) => matchesWhere(row, where))
        .sort((a, b) => String(a[keyField]).localeCompare(String(b[keyField])));
      return matched.slice(0, take).map((row) => ({ [keyField]: row[keyField] }));
    }),
    deleteMany: vi.fn(async ({ where }: { where: Record<string, any> }) => {
      const keys: string[] = where[keyField]?.in ?? [];
      const before = rows.length;
      rows = rows.filter((row) => !keys.includes(row[keyField]));
      return { count: before - rows.length };
    }),
  };
  return {
    store,
    remaining: () => rows.map((row) => row[keyField]),
  };
}

function makeStores(initial: {
  nonces?: Row[];
  sessions?: Row[];
  tokens?: Row[];
  deliveries?: Row[];
} = {}) {
  const authNonce = fakeStore(initial.nonces ?? [], "address");
  const userSession = fakeStore(initial.sessions ?? []);
  const emailVerificationToken = fakeStore(initial.tokens ?? []);
  const webhookDelivery = fakeStore(initial.deliveries ?? []);
  const stores: CleanupStores = {
    authNonce: authNonce.store,
    userSession: userSession.store,
    emailVerificationToken: emailVerificationToken.store,
    webhookDelivery: webhookDelivery.store,
  };
  return { stores, authNonce, userSession, emailVerificationToken, webhookDelivery };
}

const NOW = new Date("2026-06-01T00:00:00.000Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 60 * 60 * 1000);
const hoursFromNow = (hours: number) => new Date(NOW.getTime() + hours * 60 * 60 * 1000);

describe("cleanupExpiredAuthRows (#239, #554)", () => {
  it("deletes expired auth/verification rows and old completed webhook deliveries", async () => {
    const f = makeStores({
      nonces: [
        { address: "GEXPIRED", expiresAt: hoursAgo(1) },
        { address: "GACTIVE", expiresAt: hoursFromNow(1) },
        { address: "GBOUNDARY", expiresAt: NOW },
      ],
      sessions: [
        { id: "s_expired", expiresAt: hoursAgo(2) },
        { id: "s_active", expiresAt: hoursFromNow(2) },
      ],
      tokens: [
        { id: "t_expired", expiresAt: hoursAgo(3) },
        { id: "t_active", expiresAt: hoursFromNow(3) },
      ],
      deliveries: [
        {
          id: "d_success_old",
          status: "SUCCESS",
          updatedAt: daysAgo(DEFAULT_WEBHOOK_SUCCESS_RETENTION_DAYS + 1),
        },
        {
          id: "d_success_recent",
          status: "SUCCESS",
          updatedAt: daysAgo(DEFAULT_WEBHOOK_SUCCESS_RETENTION_DAYS - 1),
        },
        {
          id: "d_dead_old",
          status: "DEAD_LETTER",
          updatedAt: daysAgo(DEFAULT_WEBHOOK_DEAD_LETTER_RETENTION_DAYS + 1),
        },
        {
          id: "d_dead_recent",
          status: "DEAD_LETTER",
          updatedAt: daysAgo(DEFAULT_WEBHOOK_DEAD_LETTER_RETENTION_DAYS - 1),
        },
        {
          id: "d_pending_old",
          status: "PENDING_RETRY",
          updatedAt: daysAgo(500),
        },
      ],
    });

    const result = await cleanupExpiredAuthRows(f.stores, NOW);

    expect(result).toEqual({
      nonces: 1,
      sessions: 1,
      verificationTokens: 1,
      webhookSuccess: 1,
      webhookDeadLetters: 1,
    });
    expect(f.authNonce.remaining()).toEqual(["GACTIVE", "GBOUNDARY"]);
    expect(f.userSession.remaining()).toEqual(["s_active"]);
    expect(f.emailVerificationToken.remaining()).toEqual(["t_active"]);
    // Pending retry rows are never pruned, regardless of age.
    expect(f.webhookDelivery.remaining()).toEqual([
      "d_success_recent",
      "d_dead_recent",
      "d_pending_old",
    ]);

    const nonceCall = f.authNonce.store.findMany.mock.calls[0][0];
    expect(nonceCall).toMatchObject({
      where: { expiresAt: { lt: NOW } },
      select: { address: true },
    });
    const tokenCall = f.emailVerificationToken.store.findMany.mock.calls[0][0];
    expect(tokenCall).toMatchObject({
      where: { expiresAt: { lt: NOW } },
      select: { id: true },
    });
  });

  it("sweeps each webhook status with its own retention window", async () => {
    const f = makeStores({
      deliveries: [
        { id: "s_45d", status: "SUCCESS", updatedAt: daysAgo(45) },
        { id: "d_45d", status: "DEAD_LETTER", updatedAt: daysAgo(45) },
      ],
    });

    const result = await cleanupExpiredAuthRows(f.stores, NOW, {
      webhookSuccessRetentionDays: 30,
      webhookDeadLetterRetentionDays: 60,
    });

    expect(result.webhookSuccess).toBe(1);
    expect(result.webhookDeadLetters).toBe(0);
    expect(f.webhookDelivery.remaining()).toEqual(["d_45d"]);
  });

  it("deletes in bounded batches until the backlog is drained", async () => {
    const nonces = Array.from({ length: 5 }, (_, index) => ({
      address: `GEXPIRED_${index}`,
      expiresAt: hoursAgo(1),
    }));
    const f = makeStores({ nonces });

    const first = await cleanupExpiredAuthRows(f.stores, NOW, { batchSize: 2 });
    expect(first.nonces).toBe(5);
    expect(f.authNonce.store.findMany).toHaveBeenCalledTimes(3);
    expect(f.authNonce.store.deleteMany).toHaveBeenCalledTimes(3);
    expect(f.authNonce.remaining()).toEqual([]);

    // Idempotent: a second sweep finds nothing and deletes nothing.
    const second = await cleanupExpiredAuthRows(f.stores, NOW, { batchSize: 2 });
    expect(second.nonces).toBe(0);
    expect(f.authNonce.store.findMany).toHaveBeenCalledTimes(4);
    expect(f.authNonce.store.deleteMany).toHaveBeenCalledTimes(3);
  });

  it("stops at maxBatchesPerTarget when a backlog is larger than the cap", async () => {
    const nonces = Array.from({ length: 5 }, (_, index) => ({
      address: `GEXPIRED_${index}`,
      expiresAt: hoursAgo(1),
    }));
    const f = makeStores({ nonces });

    const result = await cleanupExpiredAuthRows(f.stores, NOW, {
      batchSize: 2,
      maxBatchesPerTarget: 2,
    });

    expect(result.nonces).toBe(4);
    expect(f.authNonce.remaining()).toEqual(["GEXPIRED_4"]);
  });

  it("still cleans the other targets when one fails, then rethrows", async () => {
    const f = makeStores({
      nonces: [{ address: "GEXPIRED", expiresAt: hoursAgo(1) }],
      sessions: [{ id: "s_expired", expiresAt: hoursAgo(1) }],
      tokens: [{ id: "t_expired", expiresAt: hoursAgo(1) }],
    });
    f.authNonce.store.findMany.mockRejectedValue(new Error("db down"));

    await expect(cleanupExpiredAuthRows(f.stores, NOW)).rejects.toThrow("db down");
    expect(f.userSession.remaining()).toEqual([]);
    expect(f.emailVerificationToken.remaining()).toEqual([]);
  });
});

describe("startCleanupJob (#554)", () => {
  it("is disabled when the interval is 0", () => {
    const f = makeStores();
    const job = startCleanupJob({ stores: f.stores, intervalMs: 0 });

    expect(f.authNonce.store.findMany).not.toHaveBeenCalled();
    job.stop();
  });

  it("sweeps at startup and on every interval until stopped", async () => {
    vi.useFakeTimers();
    try {
      const f = makeStores();
      const job = startCleanupJob({ stores: f.stores, intervalMs: 1000, log: () => undefined });
      await vi.advanceTimersByTimeAsync(0);
      expect(f.authNonce.store.findMany).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(2000);
      expect(f.authNonce.store.findMany).toHaveBeenCalledTimes(3);

      job.stop();
      await vi.advanceTimersByTimeAsync(5000);
      expect(f.authNonce.store.findMany).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips sweeps on a non-leader replica", async () => {
    const f = makeStores({
      nonces: [{ address: "GEXPIRED", expiresAt: hoursAgo(1) }],
    });
    let leader = false;
    const job = startCleanupJob({
      stores: f.stores,
      intervalMs: 0,
      isLeader: () => leader,
      log: () => undefined,
    });

    await expect(job.runOnce()).resolves.toBeNull();
    expect(f.authNonce.store.findMany).not.toHaveBeenCalled();

    leader = true;
    const result = await job.runOnce();
    expect(result?.nonces).toBe(1);
    expect(f.authNonce.remaining()).toEqual([]);
  });

  it("logs removed counts across all cleanup targets", async () => {
    const f = makeStores({
      nonces: [{ address: "GEXPIRED", expiresAt: hoursAgo(1) }],
      sessions: [{ id: "s_expired", expiresAt: hoursAgo(1) }],
      tokens: [{ id: "t_expired", expiresAt: hoursAgo(1) }],
      deliveries: [
        { id: "d_success", status: "SUCCESS", updatedAt: daysAgo(60) },
        { id: "d_dead", status: "DEAD_LETTER", updatedAt: daysAgo(120) },
      ],
    });
    const log = vi.fn();
    const job = startCleanupJob({ stores: f.stores, intervalMs: 0, log });

    await job.runOnce();

    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("1 nonce(s), 1 session(s), 1 verification token(s)"),
    );
    expect(log.mock.calls[0][0]).toContain("1 dead-letter webhook delivery row(s)");
  });

  it("logs instead of throwing when a sweep fails", async () => {
    const f = makeStores();
    f.authNonce.store.findMany.mockRejectedValue(new Error("boom"));
    const errorLog = vi.fn();
    const job = startCleanupJob({ stores: f.stores, intervalMs: 0, errorLog });

    await expect(job.runOnce()).resolves.toBeNull();
    expect(errorLog).toHaveBeenCalled();
  });
});

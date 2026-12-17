import { describe, it, expect, vi, afterEach } from "vitest";
import { nativeToScVal, xdr } from "@stellar/stellar-sdk";
import {
  IndexerLeaseManager,
  leaseId,
  type IndexerLeaseRow,
  type IndexerLeaseStore,
} from "../lib/indexerLease";
import {
  dispatchEvent,
  getRetentionGap,
  processContractEvents,
  type CursorStore,
  type IndexerStore,
} from "../indexer";
import type { ContractEventLike } from "../lib/events";
import { RPC_LEDGER_WINDOW } from "../indexer";

function makeLeaseStore() {
  const rows = new Map<string, IndexerLeaseRow>();
  const store: IndexerLeaseStore = {
    async tryAcquire({ id, network, contractId, ownerId, now, expiresAt }) {
      const existing = rows.get(id);
      if (existing && existing.expiresAt.getTime() > now.getTime()) return false;
      rows.set(id, {
        id,
        network,
        contractId,
        ownerId,
        acquiredAt: now,
        heartbeatAt: now,
        expiresAt,
      });
      return true;
    },
    async renew({ id, ownerId, now, expiresAt }) {
      const existing = rows.get(id);
      if (!existing || existing.ownerId !== ownerId || existing.expiresAt.getTime() <= now.getTime()) {
        return false;
      }
      existing.heartbeatAt = now;
      existing.expiresAt = expiresAt;
      return true;
    },
    async release({ id, ownerId }) {
      const existing = rows.get(id);
      if (existing && existing.ownerId === ownerId) rows.delete(id);
    },
  };
  return { store, rows };
}

describe("indexer leader election (#504)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("elects one leader across replicas and fails over after the lease expires", async () => {
    let nowMs = Date.parse("2026-12-16T00:00:00Z");
    const now = () => new Date(nowMs);
    const { store, rows } = makeLeaseStore();
    const make = (ownerId: string) =>
      new IndexerLeaseManager({
        store,
        network: "testnet",
        contractIds: ["C1"],
        ownerId,
        ttlMs: 1_000,
        heartbeatMs: 300,
        now,
      });

    const replicaA = make("replica-a");
    const replicaB = make("replica-b");

    expect(await replicaA.acquire()).toBe(true);
    expect(await replicaB.acquire()).toBe(false);
    expect(replicaA.isLeader).toBe(true);
    expect(replicaB.isLeader).toBe(false);

    // While A's lease is valid, B cannot take over.
    nowMs += 500;
    expect(await replicaB.acquire()).toBe(false);

    // A stops heartbeating; after TTL expiry B takes over.
    nowMs += 600;
    expect(await replicaB.acquire()).toBe(true);
    expect(replicaB.isLeader).toBe(true);
    expect(rows.get(leaseId("testnet", "C1"))?.ownerId).toBe("replica-b");

    // The old leader learns it lost leadership on its next heartbeat.
    const renewed = await store.renew({
      id: leaseId("testnet", "C1"),
      ownerId: "replica-a",
      now: new Date(nowMs),
      expiresAt: new Date(nowMs + 1_000),
    });
    expect(renewed).toBe(false);
    await replicaB.stop();
  });

  it("does not let two replicas split a multi-contract deployment", async () => {
    const nowMs = Date.parse("2026-12-16T00:00:00Z");
    const { store } = makeLeaseStore();
    const opts = {
      store,
      network: "testnet",
      contractIds: ["C1", "C2"],
      ttlMs: 1_000,
      now: () => new Date(nowMs),
    };
    const replicaA = new IndexerLeaseManager({ ...opts, ownerId: "a" });
    const replicaB = new IndexerLeaseManager({ ...opts, ownerId: "b" });

    const [a, b] = await Promise.all([replicaA.acquire(), replicaB.acquire()]);
    expect(Number(a) + Number(b)).toBe(1);

    // Partial acquisition is released, so the loser owns no lease at all.
    const loser = a ? replicaB : replicaA;
    expect(loser.isLeader).toBe(false);
  });

  it("heartbeats renew the lease and stop() releases ownership", async () => {
    vi.useFakeTimers();
    const now = () => new Date();
    const { store, rows } = makeLeaseStore();
    const renewSpy = vi.spyOn(store, "renew");
    const manager = new IndexerLeaseManager({
      store,
      network: "testnet",
      contractIds: ["C1"],
      ownerId: "owner-a",
      ttlMs: 1_000,
      heartbeatMs: 300,
      now,
    });
    expect(await manager.acquire()).toBe(true);
    manager.start();
    await vi.advanceTimersByTimeAsync(350);
    expect(renewSpy).toHaveBeenCalled();
    expect(manager.isLeader).toBe(true);

    await manager.stop();
    expect(rows.has(leaseId("testnet", "C1"))).toBe(false);
  });
});

function mapVal(entries: Record<string, xdr.ScVal>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    Object.entries(entries).map(
      ([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val }),
    ),
  );
}

describe("duplicate replay and retention safety (#504)", () => {
  it("dispatches a replayed event id once: no duplicate release or notification", async () => {
    const job: any = {
      id: "job_1",
      escrowId: 7n,
      asset: "USDC",
      status: "ACTIVE",
      milestones: [
        {
          id: "m0",
          index: 0,
          status: "PENDING",
          amount: "1",
          releasedAmount: "0",
          releaseEventIds: [],
        },
      ],
    };
    const processed = new Map<string, any>();
    const notifications: any[] = [];
    const store: any = {
      job: {
        findUnique: vi.fn(async ({ where }: any) => (where.escrowId === 7n ? job : null)),
        update: vi.fn(async ({ data }: any) => Object.assign(job, data)),
      },
      milestone: {
        update: vi.fn(async ({ where, data }: any) => {
          const milestone = job.milestones.find((m: any) => m.id === where.id);
          if (milestone) Object.assign(milestone, data);
          return milestone;
        }),
      },
      indexerProcessedEvent: {
        findUnique: vi.fn(async ({ where }: any) => processed.get(where.id) ?? null),
        upsert: vi.fn(async ({ create }: any) => {
          processed.set(create.id, create);
          return create;
        }),
      },
      notification: {
        findUnique: vi.fn(async ({ where }: any) =>
          notifications.find((n) => n.dedupeKey === where.dedupeKey) ?? null,
        ),
        create: vi.fn(async ({ data }: any) => {
          notifications.push(data);
          return data;
        }),
      },
    };

    const event: ContractEventLike = {
      id: "evt-dup",
      ledger: 50,
      topic: [xdr.ScVal.scvSymbol("milestone_released"), nativeToScVal(7n, { type: "u64" })],
      value: mapVal({
        index: nativeToScVal(0, { type: "u32" }),
        amount: nativeToScVal(5_000_000n, { type: "i128" }),
      }),
    };

    await dispatchEvent(event, store as IndexerStore);
    await dispatchEvent(event, store as IndexerStore);
    await dispatchEvent(event, store as IndexerStore);

    expect(job.milestones[0].releasedAmount).toBe("0.5");
    expect(job.milestones[0].status).toBe("PENDING");
    expect(job.milestones[0].releaseEventIds).toEqual(["evt-dup"]);
    expect(processed.size).toBe(1);
  });

  it("prevents double-counting when the same release event is processed concurrently", async () => {
    const job: any = {
      id: "job_concurrent",
      escrowId: 9n,
      asset: "USDC",
      status: "ACTIVE",
      milestones: [
        {
          id: "m0",
          index: 0,
          status: "PENDING",
          amount: "2",
          releasedAmount: "0",
          releaseEventIds: [],
        },
      ],
    };
    const processed = new Map<string, any>();
    const notifications: any[] = [];
    const store: any = {
      job: {
        findUnique: vi.fn(async ({ where }: any) => (where.escrowId === 9n ? job : null)),
        update: vi.fn(async ({ data }: any) => Object.assign(job, data)),
      },
      milestone: {
        update: vi.fn(async ({ where, data }: any) => {
          const milestone = job.milestones.find((m: any) => m.id === where.id);
          if (milestone) Object.assign(milestone, data);
          return milestone;
        }),
      },
      indexerProcessedEvent: {
        findUnique: vi.fn(async ({ where }: any) => processed.get(where.id) ?? null),
        upsert: vi.fn(async ({ create }: any) => {
          if (processed.has(create.id)) return processed.get(create.id);
          processed.set(create.id, create);
          return create;
        }),
      },
      notification: {
        findUnique: vi.fn(async ({ where }: any) =>
          notifications.find((n) => n.dedupeKey === where.dedupeKey) ?? null,
        ),
        create: vi.fn(async ({ data }: any) => {
          notifications.push(data);
          return data;
        }),
      },
    };

    const event: ContractEventLike = {
      id: "evt-concurrent",
      ledger: 77,
      topic: [xdr.ScVal.scvSymbol("milestone_released"), nativeToScVal(9n, { type: "u64" })],
      value: mapVal({
        index: nativeToScVal(0, { type: "u32" }),
        amount: nativeToScVal(1_000_000n, { type: "i128" }),
      }),
    };

    await Promise.all([
      dispatchEvent(event, store as IndexerStore),
      dispatchEvent(event, store as IndexerStore),
      dispatchEvent(event, store as IndexerStore),
    ]);

    expect(job.milestones[0].releasedAmount).toBe("0.1");
    expect(job.milestones[0].status).toBe("PENDING");
    expect(job.milestones[0].releaseEventIds).toEqual(["evt-concurrent"]);
    expect(processed.size).toBe(1);
    expect(notifications.length).toBeLessThanOrEqual(1);
  });

  it("conserves totals across partial releases and multiple milestones on replay", async () => {
    const job: any = {
      id: "job_partial",
      escrowId: 11n,
      asset: "USDC",
      status: "ACTIVE",
      milestones: [
        {
          id: "m0",
          index: 0,
          status: "PENDING",
          amount: "1",
          releasedAmount: "0",
          releaseEventIds: [],
        },
        {
          id: "m1",
          index: 1,
          status: "PENDING",
          amount: "1",
          releasedAmount: "0",
          releaseEventIds: [],
        },
      ],
    };
    const processed = new Map<string, any>();
    const notifications: any[] = [];
    const store: any = {
      job: {
        findUnique: vi.fn(async ({ where }: any) => (where.escrowId === 11n ? job : null)),
        update: vi.fn(async ({ data }: any) => Object.assign(job, data)),
      },
      milestone: {
        update: vi.fn(async ({ where, data }: any) => {
          const milestone = job.milestones.find((m: any) => m.id === where.id);
          if (milestone) Object.assign(milestone, data);
          return milestone;
        }),
      },
      indexerProcessedEvent: {
        findUnique: vi.fn(async ({ where }: any) => processed.get(where.id) ?? null),
        upsert: vi.fn(async ({ create }: any) => {
          if (processed.has(create.id)) return processed.get(create.id);
          processed.set(create.id, create);
          return create;
        }),
      },
      notification: {
        findUnique: vi.fn(async ({ where }: any) =>
          notifications.find((n) => n.dedupeKey === where.dedupeKey) ?? null,
        ),
        create: vi.fn(async ({ data }: any) => {
          notifications.push(data);
          return data;
        }),
      },
    };

    const partial: ContractEventLike = {
      id: "evt-partial",
      ledger: 80,
      topic: [xdr.ScVal.scvSymbol("milestone_released"), nativeToScVal(11n, { type: "u64" })],
      value: mapVal({
        index: nativeToScVal(0, { type: "u32" }),
        amount: nativeToScVal(2_500_000n, { type: "i128" }),
      }),
    };
    const full: ContractEventLike = {
      id: "evt-full",
      ledger: 81,
      topic: [xdr.ScVal.scvSymbol("milestone_released"), nativeToScVal(11n, { type: "u64" })],
      value: mapVal({
        index: nativeToScVal(1, { type: "u32" }),
        amount: nativeToScVal(10_000_000n, { type: "i128" }),
      }),
    };

    await dispatchEvent(partial, store as IndexerStore);
    await dispatchEvent(partial, store as IndexerStore);
    await dispatchEvent(full, store as IndexerStore);
    await dispatchEvent(full, store as IndexerStore);

    expect(job.milestones[0].releasedAmount).toBe("0.25");
    expect(job.milestones[0].status).toBe("PENDING");
    expect(job.milestones[1].releasedAmount).toBe("1");
    expect(job.milestones[1].status).toBe("RELEASED");
    expect(processed.size).toBe(2);
    const totalReleased = job.milestones.reduce(
      (sum: number, m: any) => sum + Number(m.releasedAmount),
      0,
    );
    expect(totalReleased).toBeCloseTo(1.25, 6);
  });

  it("does not advance the cursor past a failed event but still processes later ones", async () => {
    const CONTRACT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
    const events = [
      { id: "e1", ledger: 10, topic: [xdr.ScVal.scvSymbol("a")], value: xdr.ScVal.scvVoid() },
      { id: "e2", ledger: 11, topic: [xdr.ScVal.scvSymbol("b")], value: xdr.ScVal.scvVoid() },
    ] as ContractEventLike[];
    const source = { getEvents: vi.fn(async () => ({ events, latestLedger: 11 })) };
    let cursorValue = 9; // pretends ledger 10 wasn't applied
    const cursor: CursorStore = {
      get: async () => cursorValue,
      set: async (ledger) => {
        cursorValue = ledger;
      },
    };
    const dispatch = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(undefined);
    const onError = vi.fn(async () => undefined);
    const next = await processContractEvents(source, cursor, [CONTRACT], dispatch, onError);
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(next).toBe(9);
    expect(cursorValue).toBe(9);
  });

  it("detects a retention-window gap and invokes the alert hook", async () => {
    const cursor = 100;
    const latest = cursor + RPC_LEDGER_WINDOW + 250;
    expect(getRetentionGap(cursor, latest)).toMatchObject({
      cursorLedger: cursor,
      gapLedgers: 250,
    });
    expect(getRetentionGap(latest - RPC_LEDGER_WINDOW, latest)).toBeNull();

    const source = {
      getLatestLedger: vi.fn(async () => latest),
      getEvents: vi.fn(async () => ({ events: [], latestLedger: latest })),
    };
    let value = cursor;
    const cursorStore: CursorStore = {
      get: async () => value,
      set: async (ledger) => {
        value = ledger;
      },
    };
    const alert = vi.fn(async () => undefined);
    await processContractEvents(
      source,
      cursorStore,
      ["CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM"],
      vi.fn(),
      vi.fn(),
      { alertRetentionGap: alert },
    );
    expect(alert).toHaveBeenCalledWith(
      expect.objectContaining({ cursorLedger: cursor, latestLedger: latest }),
    );
  });
});

import { describe, expect, it, beforeEach, afterAll, beforeAll } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { idempotency, clearIdempotencyCache } from "../middleware/idempotency";

function createTestApp() {
  const app = express();
  app.use(express.json());

  // Test endpoint using idempotency middleware
  app.post("/test-idempotent", idempotency(), (req, res) => {
    app.locals.handlerExecutionCount =
      (app.locals.handlerExecutionCount ?? 0) + 1;
    return res.status(201).json({
      success: true,
      data: req.body,
      executionNumber: app.locals.handlerExecutionCount,
    });
  });

  return app;
}

describe("Idempotency Middleware (issue #267)", () => {
  let server: Server;
  let baseUrl: string;
  let handlerExecutionCount = 0;

  beforeAll(async () => {
    const app = createTestApp();

    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("No port");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });

  beforeEach(() => {
    clearIdempotencyCache();
    handlerExecutionCount = 0;
  });

  it("executes handler normally when Idempotency-Key is not provided", async () => {
    const res1 = await fetch(`${baseUrl}/test-idempotent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ item: "job-1" }),
    });
    expect(res1.status).toBe(201);
    expect(res1.headers.get("Idempotent-Replay")).toBeNull();
    const data1 = (await res1.json()) as { executionNumber: number };
    expect(data1.executionNumber).toBe(1);

    const res2 = await fetch(`${baseUrl}/test-idempotent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ item: "job-1" }),
    });
    expect(res2.status).toBe(201);
    expect(res2.headers.get("Idempotent-Replay")).toBeNull();
    const data2 = (await res2.json()) as { executionNumber: number };
    expect(data2.executionNumber).toBe(2);
    expect(handlerExecutionCount).toBe(2);
  });

  it("replays cached response on duplicate request with same Idempotency-Key and payload", async () => {
    const key = "test-key-abc-123";
    const payload = { title: "Smart Contract Audit", budget: 1000 };

    // First request: executes handler
    const res1 = await fetch(`${baseUrl}/test-idempotent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": key,
      },
      body: JSON.stringify(payload),
    });

    expect(res1.status).toBe(201);
    expect(res1.headers.get("Idempotent-Replay")).toBeNull();
    const data1 = (await res1.json()) as { executionNumber: number };
    expect(data1.executionNumber).toBe(1);
    expect(handlerExecutionCount).toBe(1);

    // Second request: replayed without re-executing handler
    const res2 = await fetch(`${baseUrl}/test-idempotent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": key,
      },
      body: JSON.stringify(payload),
    });

    expect(res2.status).toBe(201);
    expect(res2.headers.get("Idempotent-Replay")).toBe("true");
    const data2 = (await res2.json()) as { executionNumber: number };
    expect(data2.executionNumber).toBe(1);
    expect(handlerExecutionCount).toBe(1); // handler was not run again
  });

  it("returns 422 Conflict when the same key is used with a different payload", async () => {
    const key = "shared-conflict-key";

    const res1 = await fetch(`${baseUrl}/test-idempotent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": key,
      },
      body: JSON.stringify({ amount: 100 }),
    });
    expect(res1.status).toBe(201);

    // Different payload
    const res2 = await fetch(`${baseUrl}/test-idempotent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": key,
      },
      body: JSON.stringify({ amount: 200 }),
    });

    expect(res2.status).toBe(422);
    const body2 = (await res2.json()) as { error: { message: string } };
    expect(body2.error.message).toMatch(/idempotency key already used/i);
  });

  it("executes the mutation once for concurrent duplicate requests and returns the same result", async () => {
    const key = "concurrent-key-001";
    const payload = { action: "release-escrow", amount: 500 };

    const makeRequest = () =>
      fetch(`${baseUrl}/test-idempotent`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": key,
        },
        body: JSON.stringify(payload),
      });

    const responses = await Promise.all([makeRequest(), makeRequest()]);
    const bodies = (await Promise.all(
      responses.map((r) => r.json()),
    )) as Array<{ executionNumber: number }>;

    expect(handlerExecutionCount).toBe(1);
    expect(responses.every((r) => r.status === 201)).toBe(true);
    expect(bodies[0].executionNumber).toBe(1);
    expect(bodies[1].executionNumber).toBe(1);
  });

  it("does not return a cached response when the same key is reused on a different route", async () => {
    const app = express();
    app.use(express.json());

    let routeAExecutions = 0;
    let routeBExecutions = 0;

    app.post("/route-a", idempotency(), (_req, res) => {
      routeAExecutions++;
      return res.status(201).json({ route: "a", executionNumber: routeAExecutions });
    });

    app.post("/route-b", idempotency(), (_req, res) => {
      routeBExecutions++;
      return res.status(201).json({ route: "b", executionNumber: routeBExecutions });
    });

    const routeServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const addr = routeServer.address();
    if (!addr || typeof addr === "string") throw new Error("No port");
    const routeBaseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const key = "cross-route-key-001";
      const payload = { item: "same-payload" };

      const resA = await fetch(`${routeBaseUrl}/route-a`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": key,
        },
        body: JSON.stringify(payload),
      });
      expect(resA.status).toBe(201);
      const bodyA = (await resA.json()) as { route: string };
      expect(bodyA.route).toBe("a");

      const resB = await fetch(`${routeBaseUrl}/route-b`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": key,
        },
        body: JSON.stringify(payload),
      });
      expect(resB.status).toBe(201);
      expect(resB.headers.get("Idempotent-Replay")).toBeNull();
      const bodyB = (await resB.json()) as { route: string };
      expect(bodyB.route).toBe("b");
      expect(routeAExecutions).toBe(1);
      expect(routeBExecutions).toBe(1);
    } finally {
      await new Promise<void>((resolve, reject) =>
        routeServer.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it("expires cached idempotency records after the configured TTL", async () => {
    const app = express();
    app.use(express.json());

    let executions = 0;
    app.post("/ttl-endpoint", idempotency({ ttlMs: 50 }), (_req, res) => {
      executions++;
      return res.status(201).json({ executionNumber: executions });
    });

    const ttlServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const addr = ttlServer.address();
    if (!addr || typeof addr === "string") throw new Error("No port");
    const ttlBaseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const key = "ttl-key-001";
      const payload = { item: "expiring" };

      const res1 = await fetch(`${ttlBaseUrl}/ttl-endpoint`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": key,
        },
        body: JSON.stringify(payload),
      });
      expect(res1.status).toBe(201);
      const body1 = (await res1.json()) as { executionNumber: number };
      expect(body1.executionNumber).toBe(1);

      // Wait for the TTL to elapse
      await new Promise((resolve) => setTimeout(resolve, 100));

      const res2 = await fetch(`${ttlBaseUrl}/ttl-endpoint`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": key,
        },
        body: JSON.stringify(payload),
      });
      expect(res2.status).toBe(201);
      expect(res2.headers.get("Idempotent-Replay")).toBeNull();
      const body2 = (await res2.json()) as { executionNumber: number };
      expect(body2.executionNumber).toBe(2);
      expect(executions).toBe(2);
    } finally {
      await new Promise<void>((resolve, reject) =>
        ttlServer.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it("does not cache 4xx error responses so the request can be retried after correction", async () => {
    const app = express();
    app.use(express.json());

    let executions = 0;
    app.post("/validated-endpoint", idempotency(), (req, res) => {
      executions++;
      const amount = (req.body as { amount?: number }).amount;
      if (typeof amount !== "number" || amount <= 0) {
        return res.status(400).json({ error: { message: "amount must be positive" } });
      }
      return res.status(201).json({ success: true, amount });
    });

    const validationServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const addr = validationServer.address();
    if (!addr || typeof addr === "string") throw new Error("No port");
    const validationBaseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const key = "validation-key-001";

      // First attempt fails validation
      const res1 = await fetch(`${validationBaseUrl}/validated-endpoint`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": key,
        },
        body: JSON.stringify({ amount: -5 }),
      });
      expect(res1.status).toBe(400);

      // Retry with corrected payload using the same key
      const res2 = await fetch(`${validationBaseUrl}/validated-endpoint`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": key,
        },
        body: JSON.stringify({ amount: 25 }),
      });
      expect(res2.status).toBe(201);
      expect(res2.headers.get("Idempotent-Replay")).toBeNull();
      const body2 = (await res2.json()) as { success: boolean; amount: number };
      expect(body2.success).toBe(true);
      expect(body2.amount).toBe(25);
      expect(executions).toBe(2);
    } finally {
      await new Promise<void>((resolve, reject) =>
        validationServer.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it("does not share idempotency state across separate app instances (restart/multi-replica behavior)", async () => {
    const key = "restart-key-001";
    const payload = { item: "restart-test" };

    // First app instance
    const app1 = createTestApp();
    const server1 = await new Promise<Server>((resolve) => {
      const s = app1.listen(0, "127.0.0.1", () => resolve(s));
    });
    const addr1 = server1.address();
    if (!addr1 || typeof addr1 === "string") throw new Error("No port");
    const baseUrl1 = `http://127.0.0.1:${addr1.port}`;

    // Second app instance simulating a separate replica / restarted process
    const app2 = createTestApp();
    const server2 = await new Promise<Server>((resolve) => {
      const s = app2.listen(0, "127.0.0.1", () => resolve(s));
    });
    const addr2 = server2.address();
    if (!addr2 || typeof addr2 === "string") throw new Error("No port");
    const baseUrl2 = `http://127.0.0.1:${addr2.port}`;

    try {
      const res1 = await fetch(`${baseUrl1}/test-idempotent`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": key,
        },
        body: JSON.stringify(payload),
      });
      expect(res1.status).toBe(201);
      const body1 = (await res1.json()) as { executionNumber: number };
      expect(body1.executionNumber).toBe(1);

      // Second replica has no knowledge of the first replica's in-memory record,
      // so it executes the handler rather than replaying stale state.
      const res2 = await fetch(`${baseUrl2}/test-idempotent`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": key,
        },
        body: JSON.stringify(payload),
      });
      expect(res2.status).toBe(201);
      expect(res2.headers.get("Idempotent-Replay")).toBeNull();
      const body2 = (await res2.json()) as { executionNumber: number };
      expect(body2.executionNumber).toBe(1);
    } finally {
      await Promise.all([
        new Promise<void>((resolve, reject) =>
          server1.close((err) => (err ? reject(err) : resolve())),
        ),
        new Promise<void>((resolve, reject) =>
          server2.close((err) => (err ? reject(err) : resolve())),
        ),
      ]);
    }
  });
});

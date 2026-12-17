import { describe, expect, it, vi } from "vitest";
import {
  computeWebhookSignature,
  deliverWebhookWithRetry,
  dispatchWebhooksForEvent,
  processPendingWebhookDeliveries,
  startWebhookRetryWorker,
  validateWebhookUrl,
  type WebhookStore,
} from "../lib/webhooks";

describe("Webhook delivery and signature (issue #313)", () => {
  const secret = "test-webhook-secret-key-12345";
  const payload = JSON.stringify({ event: "milestone.released", data: { escrowId: "123" } });

  it("computes an HMAC-SHA256 signature matching the payload and secret", () => {
    const signature = computeWebhookSignature(payload, secret);
    expect(signature).toBeDefined();
    expect(signature).toMatch(/^[0-9a-f]{64}$/);

    // Recomputing with same secret and payload is deterministic
    expect(computeWebhookSignature(payload, secret)).toBe(signature);

    // Different secret produces different signature
    expect(computeWebhookSignature(payload, "different-secret")).not.toBe(signature);
  });

  it("delivers payload with X-Signature-SHA256 header", async () => {
    let capturedHeaders: Record<string, string> = {};
    let capturedBody = "";

    const mockFetch = vi.fn().mockImplementation(async (_url, options) => {
      capturedHeaders = options.headers;
      capturedBody = options.body;
      return { ok: true, status: 200, statusText: "OK" };
    });

    const result = await deliverWebhookWithRetry(
      "https://example.com/webhook",
      payload,
      secret,
      "milestone.released",
      {
        fetchFn: mockFetch as unknown as typeof fetch,
        initialDelayMs: 1,
      },
    );

    expect(result.success).toBe(true);
    expect(result.attempt).toBe(1);
    expect(capturedHeaders["X-Signature-SHA256"]).toBe(computeWebhookSignature(payload, secret));
    expect(capturedHeaders["Content-Type"]).toBe("application/json");
    expect(capturedHeaders["X-Freelance-Event"]).toBe("milestone.released");
    expect(capturedBody).toBe(payload);
  });

  it("retries delivery with exponential backoff on HTTP 500 error", async () => {
    let attempts = 0;
    const delays: number[] = [];

    const mockFetch = vi.fn().mockImplementation(async () => {
      attempts++;
      if (attempts < 3) {
        return { ok: false, status: 500, statusText: "Internal Server Error" };
      }
      return { ok: true, status: 200, statusText: "OK" };
    });

    const mockSleep = vi.fn().mockImplementation(async (ms: number) => {
      delays.push(ms);
    });

    const result = await deliverWebhookWithRetry(
      "https://example.com/webhook",
      payload,
      secret,
      "milestone.released",
      {
        fetchFn: mockFetch as unknown as typeof fetch,
        sleepFn: mockSleep,
        maxRetries: 3,
        initialDelayMs: 100,
        backoffFactor: 2,
      },
    );

    expect(result.success).toBe(true);
    expect(result.attempt).toBe(3);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([100, 200]);
  });

  it("fails after exceeding maxRetries on persistent network error", async () => {
    const mockFetch = vi.fn().mockRejectedValue(new Error("Network connection reset"));
    const delays: number[] = [];
    const mockSleep = vi.fn().mockImplementation(async (ms: number) => {
      delays.push(ms);
    });

    const result = await deliverWebhookWithRetry(
      "https://example.com/webhook",
      payload,
      secret,
      "job.funded",
      {
        fetchFn: mockFetch as unknown as typeof fetch,
        sleepFn: mockSleep,
        maxRetries: 3,
        initialDelayMs: 50,
        backoffFactor: 2,
      },
    );

    expect(result.success).toBe(false);
    expect(result.attempt).toBe(3);
    expect(result.error).toContain("Network connection reset");
    expect(delays).toEqual([50, 100]);
  });

  it("dispatches events only to active subscriptions that match the event type or '*'", async () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });

    const mockStore: WebhookStore = {
      webhookSubscription: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "sub-1",
            url: "https://service-a.com/hook",
            secret: "sec1",
            events: ["*"],
            isActive: true,
          },
          {
            id: "sub-2",
            url: "https://service-b.com/hook",
            secret: "sec2",
            events: ["dispute_opened"],
            isActive: true,
          },
          {
            id: "sub-3",
            url: "https://service-c.com/hook",
            secret: "sec3",
            events: ["milestone_released"],
            isActive: true,
          },
        ]),
      },
    };

    // Dispatch milestone_released: should match sub-1 (*) and sub-3 (milestone_released), but not sub-2
    await dispatchWebhooksForEvent(
      "milestone_released",
      { escrowId: "101", amount: "500" },
      mockStore,
      {
        fetchFn: mockFetch as unknown as typeof fetch,
        initialDelayMs: 1,
      },
    );

    expect(mockFetch).toHaveBeenCalledTimes(2);
    const calledUrls = mockFetch.mock.calls.map((call) => call[0]);
    expect(calledUrls).toContain("https://service-a.com/hook");
    expect(calledUrls).toContain("https://service-c.com/hook");
    expect(calledUrls).not.toContain("https://service-b.com/hook");
  });

  describe("Webhook decoupling and delivery metadata (issues #493, #494)", () => {
    it("does not block dispatch when a webhook endpoint hangs and enforces AbortSignal timeout", async () => {
      vi.useFakeTimers();
      try {
        let capturedSignal: AbortSignal | undefined;
        const hangingFetch = vi.fn().mockImplementation((_url, options) => {
          capturedSignal = options?.signal;
          return new Promise(() => {
            // never resolves
          });
        });

        const mockStore: WebhookStore = {
          webhookSubscription: {
            findMany: vi.fn().mockResolvedValue([
              {
                id: "sub-hang",
                url: "https://hanging.example/webhook",
                secret: "sec-hang",
                events: ["*"],
                isActive: true,
              },
            ]),
          },
          webhookDelivery: {
            create: vi.fn().mockImplementation(async (args) => ({ id: "del-hang", ...args.data })),
            findMany: vi.fn().mockResolvedValue([]),
            update: vi.fn(),
          },
        };

        const dispatchPromise = dispatchWebhooksForEvent(
          "escrow.funded",
          { escrowId: "300" },
          mockStore,
          {
            fetchFn: hangingFetch as unknown as typeof fetch,
            fetchTimeoutMs: 1000,
            maxRetries: 1,
            initialDelayMs: 1,
          },
        );

        // Indexer-side dispatch must resolve promptly without waiting on the hanging endpoint
        await vi.advanceTimersByTimeAsync(0);
        const resolved = await Promise.race([
          dispatchPromise.then(() => true),
          Promise.resolve(false),
        ]);
        expect(resolved).toBe(true);

        // The fetch was invoked with an AbortSignal for timeout enforcement
        expect(hangingFetch).toHaveBeenCalled();
        expect(capturedSignal).toBeInstanceOf(AbortSignal);
      } finally {
        vi.useRealTimers();
      }
    });

    it("bounds concurrent webhook deliveries when processing pending deliveries", async () => {
      let inFlight = 0;
      let maxInFlight = 0;

      const slowFetch = vi.fn().mockImplementation(async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        return { ok: true, status: 200, statusText: "OK" };
      });

      const pending = Array.from({ length: 10 }, (_, i) => ({
        id: `del-conc-${i}`,
        url: `https://svc-${i}.example/webhook`,
        secret: "sec",
        event: "escrow.funded",
        payload: JSON.stringify({ event: "escrow.funded", i }),
        status: "PENDING_RETRY",
        attempts: 1,
        maxAttempts: 5,
        nextRetryAt: new Date(Date.now() - 1000),
      }));

      const mockStore: WebhookStore = {
        webhookDelivery: {
          create: vi.fn(),
          findMany: vi.fn().mockResolvedValue(pending),
          update: vi.fn().mockImplementation(async (args) => args),
        },
      };

      const result = await processPendingWebhookDeliveries(mockStore, {
        fetchFn: slowFetch as unknown as typeof fetch,
        concurrency: 3,
      });

      expect(result.processed).toBe(10);
      expect(result.succeeded).toBe(10);
      expect(maxInFlight).toBeLessThanOrEqual(3);
    });

    it("includes timestamp and stable delivery id headers and reuses delivery id across retries", async () => {
      const capturedHeaders: Record<string, string>[] = [];
      let attempts = 0;

      const mockFetch = vi.fn().mockImplementation(async (_url, options) => {
        capturedHeaders.push(options.headers);
        attempts++;
        if (attempts < 2) {
          return { ok: false, status: 500, statusText: "Internal Server Error" };
        }
        return { ok: true, status: 200, statusText: "OK" };
      });

      const result = await deliverWebhookWithRetry(
        "https://example.com/webhook",
        payload,
        secret,
        "milestone.released",
        {
          fetchFn: mockFetch as unknown as typeof fetch,
          sleepFn: vi.fn().mockResolvedValue(undefined),
          maxRetries: 3,
          initialDelayMs: 1,
          deliveryId: "del-stable-123",
        },
      );

      expect(result.success).toBe(true);
      expect(capturedHeaders).toHaveLength(2);
      for (const headers of capturedHeaders) {
        expect(headers["X-Delivery-Id"]).toBe("del-stable-123");
        expect(headers["X-Webhook-Timestamp"]).toBeDefined();
        expect(headers["X-Signature-SHA256"]).toBeDefined();
      }
    });

    it("never persists plaintext subscription secrets in delivery rows", async () => {
      const secretValue = "super-secret-do-not-store";
      const createdDeliveries: any[] = [];

      const mockFetch = vi.fn().mockResolvedValue({ ok: false, status: 500, statusText: "Error" });

      const mockStore: WebhookStore = {
        webhookSubscription: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: "sub-secret",
              url: "https://example.com/hook",
              secret: secretValue,
              events: ["*"],
              isActive: true,
            },
          ]),
        },
        webhookDelivery: {
          create: vi.fn().mockImplementation(async (args) => {
            createdDeliveries.push(args.data);
            return { id: "del-secret", ...args.data };
          }),
          findMany: vi.fn().mockResolvedValue([]),
          update: vi.fn(),
        },
      };

      await dispatchWebhooksForEvent(
        "escrow.funded",
        { escrowId: "400" },
        mockStore,
        {
          fetchFn: mockFetch as unknown as typeof fetch,
          maxRetries: 1,
          initialDelayMs: 1,
        },
      );

      expect(createdDeliveries.length).toBeGreaterThan(0);
      for (const row of createdDeliveries) {
        expect(JSON.stringify(row)).not.toContain(secretValue);
        expect(row.secret).toBeUndefined();
      }
    });

    it("prevents concurrent workers from double-delivering the same attempt", async () => {
      const deliveredIds: string[] = [];
      const mockFetch = vi.fn().mockImplementation(async (_url, options) => {
        deliveredIds.push(options.headers["X-Delivery-Id"]);
        return { ok: true, status: 200, statusText: "OK" };
      });

      const pending = [
        {
          id: "del-lock-1",
          url: "https://example.com/hook",
          secret: "sec",
          event: "escrow.funded",
          payload: JSON.stringify({ event: "escrow.funded" }),
          status: "PENDING_RETRY",
          attempts: 1,
          maxAttempts: 5,
          nextRetryAt: new Date(Date.now() - 1000),
        },
      ];

      const mockStore: WebhookStore = {
        webhookDelivery: {
          create: vi.fn(),
          findMany: vi.fn().mockResolvedValue(pending),
          update: vi.fn().mockImplementation(async (args) => args),
        },
      };

      const [r1, r2] = await Promise.all([
        processPendingWebhookDeliveries(mockStore, {
          fetchFn: mockFetch as unknown as typeof fetch,
        }),
        processPendingWebhookDeliveries(mockStore, {
          fetchFn: mockFetch as unknown as typeof fetch,
        }),
      ]);

      // Only one worker should have delivered the attempt
      expect(deliveredIds.length).toBe(1);
      expect(r1.processed + r2.processed).toBe(1);
    });
  });

  describe("Automated webhook retry worker and dead-letter queue (issue #379)", () => {
    it("records failed webhook deliveries into store with status PENDING_RETRY", async () => {
      const mockFetch = vi.fn().mockResolvedValue({ ok: false, status: 502, statusText: "Bad Gateway" });
      const createdDeliveries: any[] = [];

      const mockStore: WebhookStore = {
        webhookSubscription: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: "sub-fail-1",
              url: "https://downstream-service.example/webhook",
              secret: "sec-retry",
              events: ["*"],
              isActive: true,
            },
          ]),
        },
        webhookDelivery: {
          create: vi.fn().mockImplementation(async (args) => {
            createdDeliveries.push(args.data);
            return { id: "del-1", ...args.data };
          }),
          findMany: vi.fn(),
          update: vi.fn(),
        },
      };

      await dispatchWebhooksForEvent(
        "escrow.funded",
        { escrowId: "200" },
        mockStore,
        {
          fetchFn: mockFetch as unknown as typeof fetch,
          maxRetries: 2,
          initialDelayMs: 1,
        },
      );

      expect(mockStore.webhookDelivery?.create).toHaveBeenCalledTimes(1);
      expect(createdDeliveries).toHaveLength(1);
      expect(createdDeliveries[0].status).toBe("PENDING_RETRY");
      expect(createdDeliveries[0].subscriptionId).toBe("sub-fail-1");
      expect(createdDeliveries[0].attempts).toBe(2);
      expect(createdDeliveries[0].responseCode).toBe(502);
      expect(createdDeliveries[0].nextRetryAt).toBeInstanceOf(Date);
    });

    it("retries pending deliveries and updates status to SUCCESS when delivery succeeds", async () => {
      const mockFetch = vi.fn().mockResolvedValue({ ok: true, status: 200, statusText: "OK" });
      const updatedDeliveries: any[] = [];

      const mockStore: WebhookStore = {
        webhookDelivery: {
          create: vi.fn(),
          findMany: vi.fn().mockResolvedValue([
            {
              id: "del-pending-1",
              url: "https://recovering-service.example/webhook",
              secret: "secret-recover",
              event: "milestone.approved",
              payload: JSON.stringify({ event: "milestone.approved" }),
              status: "PENDING_RETRY",
              attempts: 2,
              maxAttempts: 5,
              nextRetryAt: new Date(Date.now() - 5000),
            },
          ]),
          update: vi.fn().mockImplementation(async (args) => {
            updatedDeliveries.push(args);
            return args;
          }),
        },
      };

      const result = await processPendingWebhookDeliveries(mockStore, {
        fetchFn: mockFetch as unknown as typeof fetch,
      });

      expect(result.processed).toBe(1);
      expect(result.succeeded).toBe(1);
      expect(result.deadLettered).toBe(0);
      expect(mockStore.webhookDelivery?.update).toHaveBeenCalledWith({
        where: { id: "del-pending-1" },
        data: expect.objectContaining({
          status: "SUCCESS",
          attempts: 3,
          responseCode: 200,
        }),
      });
    });

    it("transitions exhausted deliveries to DEAD_LETTER after exceeding maxAttempts", async () => {
      const mockFetch = vi.fn().mockResolvedValue({ ok: false, status: 504, statusText: "Gateway Timeout" });
      const updatedDeliveries: any[] = [];

      const mockStore: WebhookStore = {
        webhookDelivery: {
          create: vi.fn(),
          findMany: vi.fn().mockResolvedValue([
            {
              id: "del-exhausted-1",
              url: "https://dead-service.example/webhook",
              secret: "secret-dead",
              event: "dispute.resolved",
              payload: JSON.stringify({ event: "dispute.resolved" }),
              status: "PENDING_RETRY",
              attempts: 4,
              maxAttempts: 5,
              nextRetryAt: new Date(Date.now() - 10000),
            },
          ]),
          update: vi.fn().mockImplementation(async (args) => {
            updatedDeliveries.push(args);
            return args;
          }),
        },
      };

      const result = await processPendingWebhookDeliveries(mockStore, {
        fetchFn: mockFetch as unknown as typeof fetch,
        maxAttempts: 5,
      });

      expect(result.processed).toBe(1);
      expect(result.deadLettered).toBe(1);
      expect(result.succeeded).toBe(0);
      expect(mockStore.webhookDelivery?.update).toHaveBeenCalledWith({
        where: { id: "del-exhausted-1" },
        data: expect.objectContaining({
          status: "DEAD_LETTER",
          attempts: 5,
          responseCode: 504,
        }),
      });
    });

    it("starts and stops background retry worker handle cleanly", async () => {
      const mockStore: WebhookStore = {
        webhookDelivery: {
          create: vi.fn(),
          findMany: vi.fn().mockResolvedValue([]),
          update: vi.fn(),
        },
      };

      const worker = startWebhookRetryWorker({
        store: mockStore,
        intervalMs: 10000,
      });

      expect(worker.stop).toBeInstanceOf(Function);
      expect(worker.processOnce).toBeInstanceOf(Function);

      const runResult = await worker.processOnce();
      expect(runResult.processed).toBe(0);

      worker.stop();
    });
  });

  describe("SSRF and HTTPS protections (issue #492)", () => {
    const secret = "test-webhook-secret-key-12345";
    const payload = JSON.stringify({ event: "escrow.funded", data: { escrowId: "999" } });

    const publicLookup = vi.fn().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);

    const blockedUrls: Array<[string, string]> = [
      ["plain HTTP", "http://example.com/webhook"],
      ["localhost hostname", "https://localhost/webhook"],
      ["127.0.0.1 loopback", "https://127.0.0.1/webhook"],
      ["IPv6 loopback ::1", "https://[::1]/webhook"],
      ["10/8 private range", "https://10.0.0.5/webhook"],
      ["192.168/16 private range", "https://192.168.1.10/webhook"],
      ["172.16/12 private range", "https://172.16.0.1/webhook"],
      ["link-local metadata IP", "https://169.254.169.254/latest/meta-data/"],
      ["IPv6 link-local", "https://[fe80::1]/webhook"],
      ["credentials in URL", "https://user:pass@example.com/webhook"],
    ];

    it.each(blockedUrls)("rejects %s", async (_label, url) => {
      const mockFetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });

      const result = await deliverWebhookWithRetry(url, payload, secret, "escrow.funded", {
        fetchFn: mockFetch as unknown as typeof fetch,
        lookupFn: publicLookup,
        initialDelayMs: 1,
        maxRetries: 1,
      });

      expect(result.success).toBe(false);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("rejects hostnames that resolve to private IPs after DNS resolution", async () => {
      const mockFetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });
      const privateLookup = vi.fn().mockResolvedValue([{ address: "10.1.2.3", family: 4 }]);

      const result = await deliverWebhookWithRetry(
        "https://internal-service.example/webhook",
        payload,
        secret,
        "escrow.funded",
        {
          fetchFn: mockFetch as unknown as typeof fetch,
          lookupFn: privateLookup,
          initialDelayMs: 1,
          maxRetries: 1,
        },
      );

      expect(result.success).toBe(false);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("blocks DNS rebinding where resolution changes to a private IP at delivery time", async () => {
      const mockFetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });
      const rebindingLookup = vi
        .fn()
        .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
        .mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);

      // First validation passes (public IP)
      await expect(
        validateWebhookUrl("https://rebind.example/webhook", { lookupFn: rebindingLookup }),
      ).resolves.toBeTruthy();

      // Delivery-time resolution returns loopback and must be blocked
      const result = await deliverWebhookWithRetry(
        "https://rebind.example/webhook",
        payload,
        secret,
        "escrow.funded",
        {
          fetchFn: mockFetch as unknown as typeof fetch,
          lookupFn: rebindingLookup,
          initialDelayMs: 1,
          maxRetries: 1,
        },
      );

      expect(result.success).toBe(false);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("disables automatic redirects and blocks redirect-based bypasses", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 302,
        statusText: "Found",
        headers: new Headers({ location: "http://169.254.169.254/latest/meta-data/" }),
      });

      const result = await deliverWebhookWithRetry(
        "https://example.com/webhook",
        payload,
        secret,
        "escrow.funded",
        {
          fetchFn: mockFetch as unknown as typeof fetch,
          lookupFn: publicLookup,
          initialDelayMs: 1,
          maxRetries: 1,
        },
      );

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const options = mockFetch.mock.calls[0][1];
      expect(options.redirect).toBe("manual");
      expect(result.success).toBe(false);
    });

    it("enforces outbound request timeout", async () => {
      const mockFetch = vi.fn().mockImplementation(
        (_url, options) =>
          new Promise((_resolve, reject) => {
            options.signal?.addEventListener("abort", () => {
              reject(new Error("The operation was aborted"));
            });
          }),
      );

      const result = await deliverWebhookWithRetry(
        "https://example.com/webhook",
        payload,
        secret,
        "escrow.funded",
        {
          fetchFn: mockFetch as unknown as typeof fetch,
          lookupFn: publicLookup,
          timeoutMs: 10,
          initialDelayMs: 1,
          maxRetries: 1,
        },
      );

      expect(result.success).toBe(false);
      expect(mockFetch.mock.calls[0][1].signal).toBeDefined();
    });

    it("enforces response-size limits", async () => {
      const oversized = "x".repeat(1024 * 1024 + 1);
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        text: async () => oversized,
      });

      const result = await deliverWebhookWithRetry(
        "https://example.com/webhook",
        payload,
        secret,
        "escrow.funded",
        {
          fetchFn: mockFetch as unknown as typeof fetch,
          lookupFn: publicLookup,
          maxResponseBytes: 1024,
          initialDelayMs: 1,
          maxRetries: 1,
        },
      );

      expect(result.success).toBe(false);
    });

    it("accepts valid public HTTPS URLs", async () => {
      const mockFetch = vi.fn().mockResolvedValue({ ok: true, status: 200, statusText: "OK" });

      const result = await deliverWebhookWithRetry(
        "https://example.com/webhook",
        payload,
        secret,
        "escrow.funded",
        {
          fetchFn: mockFetch as unknown as typeof fetch,
          lookupFn: publicLookup,
          initialDelayMs: 1,
        },
      );

      expect(result.success).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

});

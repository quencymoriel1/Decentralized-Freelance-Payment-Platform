import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  config: {
    NODE_ENV: "development",
    METRICS_USER: "" as string | undefined,
    METRICS_PASSWORD: "" as string | undefined,
    METRICS_TOKEN: "" as string | undefined,
    METRICS_ALLOW_UNAUTHENTICATED: false as boolean | undefined,
  },
  timingSafeEqual: vi.fn((a: Buffer, b: Buffer) => a.equals(b)),
}));

vi.mock("../config", () => ({ config: h.config }));
vi.mock("crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("crypto")>();
  return {
    ...actual,
    timingSafeEqual: (a: Buffer, b: Buffer) => h.timingSafeEqual(a, b),
  };
});

import { metricsAuth } from "../middleware/metricsAuth";

function invoke(authorization?: string, query: Record<string, unknown> = {}) {
  const headers: Record<string, string | undefined> = { authorization };
  const req = { headers, query } as unknown as Parameters<ReturnType<typeof metricsAuth>>[0];
  let statusCode = 200;
  let body: unknown;
  const res = {
    setHeader: vi.fn(),
    status(code: number) {
      statusCode = code;
      return this;
    },
    send(payload: unknown) {
      body = payload;
      return this;
    },
  } as unknown as Parameters<ReturnType<typeof metricsAuth>>[1];
  const next = vi.fn();
  metricsAuth()(req, res, next);
  return { statusCode, body, next };
}

describe("metricsAuth fail-closed behavior (issue #558)", () => {
  beforeEach(() => {
    h.config.NODE_ENV = "development";
    h.config.METRICS_USER = "";
    h.config.METRICS_PASSWORD = "";
    h.config.METRICS_TOKEN = "";
    h.config.METRICS_ALLOW_UNAUTHENTICATED = false;
    h.timingSafeEqual.mockClear();
  });

  it("denies access in development when no credentials are configured and no opt-in flag", () => {
    const result = invoke();
    expect(result.next).not.toHaveBeenCalled();
    expect(result.statusCode).toBe(401);
  });

  it("allows access in development only with explicit opt-in flag", () => {
    h.config.METRICS_ALLOW_UNAUTHENTICATED = true;
    const result = invoke();
    expect(result.next).toHaveBeenCalledTimes(1);
    expect(result.statusCode).toBe(200);
  });

  it("ignores the dev opt-in flag in production", () => {
    h.config.NODE_ENV = "production";
    h.config.METRICS_ALLOW_UNAUTHENTICATED = true;
    const result = invoke();
    expect(result.next).not.toHaveBeenCalled();
    expect(result.statusCode).toBe(503);
  });

  it("fails closed in production when no credentials are configured", () => {
    h.config.NODE_ENV = "production";
    const result = invoke();
    expect(result.next).not.toHaveBeenCalled();
    expect(result.statusCode).toBe(503);
  });

  it("requires valid bearer token when configured", () => {
    h.config.NODE_ENV = "production";
    h.config.METRICS_TOKEN = "secret-token";
    expect(invoke("Bearer wrong").statusCode).toBe(401);
    const ok = invoke("Bearer secret-token");
    expect(ok.next).toHaveBeenCalledTimes(1);
  });

  it("rejects bearer tokens supplied via query string", () => {
    h.config.NODE_ENV = "production";
    h.config.METRICS_TOKEN = "secret-token";
    const result = invoke(undefined, { token: "secret-token" });
    expect(result.next).not.toHaveBeenCalled();
    expect(result.statusCode).toBe(401);
  });

  it("rejects basic auth credentials supplied via query string", () => {
    h.config.NODE_ENV = "production";
    h.config.METRICS_USER = "metrics";
    h.config.METRICS_PASSWORD = "pass";
    const result = invoke(undefined, { user: "metrics", password: "pass" });
    expect(result.next).not.toHaveBeenCalled();
    expect(result.statusCode).toBe(401);
  });

  it("accepts valid basic auth via Authorization header", () => {
    h.config.NODE_ENV = "production";
    h.config.METRICS_USER = "metrics";
    h.config.METRICS_PASSWORD = "pass";
    const encoded = Buffer.from("metrics:pass").toString("base64");
    const ok = invoke(`Basic ${encoded}`);
    expect(ok.next).toHaveBeenCalledTimes(1);
  });

  it("rejects wrong basic auth credentials", () => {
    h.config.NODE_ENV = "production";
    h.config.METRICS_USER = "metrics";
    h.config.METRICS_PASSWORD = "pass";
    const encoded = Buffer.from("metrics:wrong").toString("base64");
    const result = invoke(`Basic ${encoded}`);
    expect(result.next).not.toHaveBeenCalled();
    expect(result.statusCode).toBe(401);
  });

  it("uses timingSafeEqual with fixed-length digests for credential comparison", () => {
    h.config.NODE_ENV = "production";
    h.config.METRICS_TOKEN = "secret-token";
    invoke("Bearer secret-token");
    expect(h.timingSafeEqual).toHaveBeenCalled();
    for (const call of h.timingSafeEqual.mock.calls) {
      const [a, b] = call as [Buffer, Buffer];
      expect(Buffer.isBuffer(a)).toBe(true);
      expect(Buffer.isBuffer(b)).toBe(true);
      expect(a.length).toBe(b.length);
    }
  });

  it("uses timingSafeEqual even when credential lengths differ", () => {
    h.config.NODE_ENV = "production";
    h.config.METRICS_TOKEN = "secret-token";
    const result = invoke("Bearer short");
    expect(result.statusCode).toBe(401);
    expect(h.timingSafeEqual).toHaveBeenCalled();
    for (const call of h.timingSafeEqual.mock.calls) {
      const [a, b] = call as [Buffer, Buffer];
      expect(a.length).toBe(b.length);
    }
  });
});

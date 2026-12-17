/**
 * openapi.test.ts
 *
 * Issue #61: a machine-readable spec, served at `/api/docs`, derived from the
 * routes' own schemas.
 *
 * The coverage test walks the routers' `stack` rather than a hand-written list,
 * so a route added to `routes/*.ts` without a `registerPath` entry in
 * `openapi.ts` fails CI instead of silently dropping out of the spec.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Express, Router } from "express";
import type { Server } from "node:http";

let baseUrl: string;
let server: Server;

beforeAll(async () => {
  const { createApp } = await import("../app");
  const app = await createApp();
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port assigned");
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 60000);

afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

/**
 * Every `METHOD /path` a router serves, with `:param` rewritten to the
 * `{param}` form OpenAPI uses.
 */
function routerRoutes(router: Router, mount: string): string[] {
  const stack = (router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }> }).stack;
  return stack
    .filter((layer) => layer.route)
    .flatMap((layer) => {
      const route = layer.route!;
      const full = route.path === "/" ? mount : `${mount}${route.path}`;
      const normalized = full.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
      return Object.entries(route.methods)
        .filter(([, enabled]) => enabled)
        .map(([method]) => `${method.toUpperCase()} ${normalized}`);
    });
}

async function allRouterRoutes(): Promise<string[]> {
  const { usersRouter } = await import("../routes/users");
  const { jobsRouter } = await import("../routes/jobs");
  const { escrowRouter } = await import("../routes/escrow");
  const { disputesRouter } = await import("../routes/disputes");
  const { reputationRouter } = await import("../routes/reputation");
  const { webhooksRouter } = await import("../routes/webhooks");

  return [
    ...routerRoutes(usersRouter, "/api/users"),
    ...routerRoutes(jobsRouter, "/api/jobs"),
    ...routerRoutes(escrowRouter, "/api/escrow"),
    ...routerRoutes(disputesRouter, "/api/disputes"),
    ...routerRoutes(reputationRouter, "/api/reputation"),
    ...routerRoutes(webhooksRouter, "/api/webhooks"),
  ];
}

/** Complete, valid production env for tests that re-import config. */
function stubValidProductionEnv(): void {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("CORS_ORIGIN", "https://app.example.com");
  vi.stubEnv("FRONTEND_URL", "https://app.example.com");
  vi.stubEnv("SOROBAN_RPC_URL", "https://soroban-testnet.stellar.org");
  vi.stubEnv("JWT_SECRET", "Pr0d-S3cret-Value-With-Plenty-Of-Variety-9xQ!");
  vi.stubEnv("DATABASE_URL", "postgresql://user:pass@db.example.com:5432/freelance");
  vi.stubEnv("METRICS_TOKEN", "metrics-production-token-1234567890");
  vi.stubEnv("ESCROW_CONTRACT_ID", "CALNRFGMUI7MLNLWO445U2BSDENF6DENURHXXFFRT6PV5GSOQX7GZGP7");
  vi.stubEnv("DISPUTE_CONTRACT_ID", "CB24TF5GPP7EA6VWK4KZWBHHSY6FWNV3DKOGSZSDK347EODGGNPN7IMF");
  vi.stubEnv("REPUTATION_CONTRACT_ID", "CA5GXR4LVH5DYGB2RZDFAM3VNJW6LQ5EKUKURSLZBJGAH7LFJAOHKSET");
  vi.stubEnv("USDC_CONTRACT_ID", "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA");
  vi.stubEnv("XLM_CONTRACT_ID", "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC");
  vi.stubEnv("DEFAULT_ASSET", "USDC");
}

describe("OpenAPI document", () => {
  it("is served as JSON at /api/docs/openapi.json", async () => {
    const res = await fetch(`${baseUrl}/api/docs/openapi.json`);

    expect(res.status).toBe(200);
    const doc = (await res.json()) as {
      openapi: string;
      info: { title: string };
      paths: Record<string, Record<string, unknown>>;
      components: { securitySchemes: Record<string, unknown> };
    };
    expect(doc.openapi).toBe("3.0.3");
    expect(doc.info.title).toMatch(/Stellar Freelance/);
    // Bearer auth is declared, since most routes need it.
    expect(doc.components.securitySchemes.bearerAuth).toBeTruthy();
  });

  it("covers every route the routers register", async () => {
    const { openApiDocument } = await import("../openapi");
    const documented = new Set(
      Object.entries(openApiDocument.paths).flatMap(([path, operations]) =>
        Object.keys(operations as Record<string, unknown>).map(
          (method) => `${method.toUpperCase()} ${path}`,
        ),
      ),
    );

    const missing = (await allRouterRoutes()).filter((route) => !documented.has(route));
    expect(missing).toEqual([]);
    // Plus the liveness and readiness probes, which are registered on the app rather than a router.
    expect(documented.has("GET /health")).toBe(true);
    expect(documented.has("GET /ready")).toBe(true);
  });

  it("derives a request body from the route's Zod schema", async () => {
    const { openApiDocument } = await import("../openapi");
    const body = openApiDocument.paths["/api/jobs"].post!.requestBody as {
      content: { "application/json": { schema: Record<string, unknown> } };
    };
    const schema = body.content["application/json"].schema as {
      properties: Record<string, any>;
      required: string[];
    };

    // Straight from `createJobSchema`: the same object `validate()` enforces.
    expect(schema.required).toEqual(["title", "description", "milestones"]);
    expect(schema.properties.asset.default).toBe("USDC");
    expect(schema.properties.milestones.minItems).toBe(1);
    // `amount` is a union of a positive number and an exact decimal string.
    expect(schema.properties.milestones.items.properties.amount.anyOf).toHaveLength(2);
  });

  it("documents standard rate limit header components (issue #262)", async () => {
    const { openApiDocument } = await import("../openapi");
    const headers = openApiDocument.components?.headers as Record<string, { description?: string; schema?: { type?: string } }>;
    expect(headers).toBeDefined();
    expect(headers["RateLimit-Limit"]).toBeDefined();
    expect(headers["RateLimit-Limit"].schema?.type).toBe("integer");
    expect(headers["RateLimit-Remaining"]).toBeDefined();
    expect(headers["RateLimit-Reset"]).toBeDefined();
    expect(headers["Retry-After"]).toBeDefined();
    expect(headers["Retry-After"].description).toMatch(/exponential backoff/i);
  });

  it("documents HTTP 429 response schemas and rate limit headers on sensitive routes (issue #262)", async () => {
    const { openApiDocument } = await import("../openapi");
    const challengeResponses = openApiDocument.paths["/api/users/challenge"].get!.responses as Record<string, any>;
    expect(challengeResponses["429"]).toBeDefined();
    expect(challengeResponses["429"].headers["Retry-After"]).toBeDefined();
    expect(challengeResponses["429"].headers["RateLimit-Limit"]).toBeDefined();
    expect(challengeResponses["200"].headers["RateLimit-Remaining"]).toBeDefined();

    const authResponses = openApiDocument.paths["/api/users/auth"].post!.responses as Record<string, any>;
    expect(authResponses["429"]).toBeDefined();
    expect(authResponses["429"].headers["Retry-After"]).toBeDefined();
    expect(authResponses["429"].content["application/json"].schema).toBeDefined();
  });

  it("serves the Swagger UI explorer at /api/docs", async () => {
    const res = await fetch(`${baseUrl}/api/docs/`);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/html/);
    expect(await res.text()).toMatch(/swagger/i);
  });

  it("is not mounted in production", async () => {
    vi.resetModules();
    stubValidProductionEnv();

    const { createApp } = (await import("../app")) as { createApp: () => Promise<Express> };
    const app = await createApp();
    const prodServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const address = prodServer.address();
    if (address === null || typeof address === "string") throw new Error("no port assigned");

    try {
      const res = await fetch(`http://127.0.0.1:${address.port}/api/docs/openapi.json`);
      expect(res.status).toBe(404);
    } finally {
      await new Promise<void>((resolve, reject) =>
        prodServer.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it("rejects ENABLE_API_DOCS=true in production (issue #558)", async () => {
    const { parseConfig } = await import("../lib/configSchema");
    const env: Record<string, string> = {
      NODE_ENV: "production",
      DATABASE_URL: "postgresql://user:pass@db.example.com:5432/freelance",
      JWT_SECRET: "Pr0d-S3cret-Value-With-Plenty-Of-Variety-9xQ!",
      SOROBAN_RPC_URL: "https://soroban-testnet.stellar.org",
      FRONTEND_URL: "https://app.example.com",
      CORS_ORIGIN: "https://app.example.com",
      METRICS_TOKEN: "metrics-production-token-1234567890",
      ESCROW_CONTRACT_ID: "CALNRFGMUI7MLNLWO445U2BSDENF6DENURHXXFFRT6PV5GSOQX7GZGP7",
      DISPUTE_CONTRACT_ID: "CB24TF5GPP7EA6VWK4KZWBHHSY6FWNV3DKOGSZSDK347EODGGNPN7IMF",
      REPUTATION_CONTRACT_ID: "CA5GXR4LVH5DYGB2RZDFAM3VNJW6LQ5EKUKURSLZBJGAH7LFJAOHKSET",
      USDC_CONTRACT_ID: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
      XLM_CONTRACT_ID: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
      ENABLE_API_DOCS: "true",
    };
    const result = parseConfig(env);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errors.some((error) => error.path === "ENABLE_API_DOCS")).toBe(true);
    }
  });
});

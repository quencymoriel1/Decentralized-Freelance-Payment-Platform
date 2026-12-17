import { describe, expect, it } from "vitest";
import { formatConfigErrors, parseConfig, parseStrictBoolean } from "../lib/configSchema";

const VALID_PROD_ENV = {
  NODE_ENV: "production",
  PORT: "3000",
  DATABASE_URL: "postgresql://user:pass@db.example.com:5432/freelance",
  JWT_SECRET: "Pr0d-S3cret-Value-With-Plenty-Of-Variety-9xQ!",
  STELLAR_NETWORK: "mainnet",
  SOROBAN_RPC_URL: "https://soroban-mainnet.example.com",
  FRONTEND_URL: "https://app.example.com",
  CORS_ORIGIN: "https://app.example.com,https://admin.example.com",
  METRICS_TOKEN: "metrics-production-token-1234567890",
  ESCROW_CONTRACT_ID: "CALNRFGMUI7MLNLWO445U2BSDENF6DENURHXXFFRT6PV5GSOQX7GZGP7",
  DISPUTE_CONTRACT_ID: "CB24TF5GPP7EA6VWK4KZWBHHSY6FWNV3DKOGSZSDK347EODGGNPN7IMF",
  REPUTATION_CONTRACT_ID: "CA5GXR4LVH5DYGB2RZDFAM3VNJW6LQ5EKUKURSLZBJGAH7LFJAOHKSET",
  USDC_CONTRACT_ID: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  XLM_CONTRACT_ID: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  ENABLE_API_DOCS: "false",
};

function errorPaths(env: Record<string, string | undefined>): string[] {
  const result = parseConfig(env);
  if (result.success) return [];
  return result.errors.map((error) => error.path);
}

describe("configuration schema (issue #558)", () => {
  it("accepts a complete valid production environment", () => {
    const result = parseConfig(VALID_PROD_ENV);
    expect(result.success).toBe(true);
  });

  it("accepts the minimal test environment with the default asset configured", () => {
    const result = parseConfig({
      NODE_ENV: "test",
      DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/test",
      JWT_SECRET: "test_secret_that_is_at_least_32_chars_long!",
      SOROBAN_RPC_URL: "https://soroban-testnet.stellar.org",
      USDC_CONTRACT_ID: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    });
    expect(result.success).toBe(true);
  });

  it("fails fast when the default asset has no configured contract", () => {
    const missingDefault = parseConfig({
      NODE_ENV: "test",
      DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/test",
      JWT_SECRET: "test_secret_that_is_at_least_32_chars_long!",
      SOROBAN_RPC_URL: "https://soroban-testnet.stellar.org",
      XLM_CONTRACT_ID: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
    });
    expect(missingDefault.success).toBe(false);
    if (!missingDefault.success) {
      expect(
        missingDefault.errors.some(
          (error) => error.path === "USDC_CONTRACT_ID" && /DEFAULT_ASSET=USDC/.test(error.message),
        ),
      ).toBe(true);
    }

    const xlmDefault = parseConfig({
      NODE_ENV: "test",
      DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/test",
      JWT_SECRET: "test_secret_that_is_at_least_32_chars_long!",
      SOROBAN_RPC_URL: "https://soroban-testnet.stellar.org",
      DEFAULT_ASSET: "xlm",
      XLM_CONTRACT_ID: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
    });
    expect(xlmDefault.success).toBe(true);
    if (xlmDefault.success) expect(xlmDefault.data.DEFAULT_ASSET).toBe("XLM");
  });

  it("rejects an unknown default asset and duplicate contract ids outside production", () => {
    const base = {
      NODE_ENV: "test",
      DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/test",
      JWT_SECRET: "test_secret_that_is_at_least_32_chars_long!",
      SOROBAN_RPC_URL: "https://soroban-testnet.stellar.org",
      USDC_CONTRACT_ID: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    };
    expect(errorPaths({ ...base, DEFAULT_ASSET: "DOGE" })).toContain("DEFAULT_ASSET");
    const duplicate = parseConfig({
      ...base,
      XLM_CONTRACT_ID: base.USDC_CONTRACT_ID,
    });
    expect(duplicate.success).toBe(false);
    if (!duplicate.success) {
      expect(duplicate.errors.some((error) => /distinct/.test(error.message))).toBe(true);
    }
  });

  it("parses only unambiguous booleans and rejects ambiguous values", () => {
    expect(parseStrictBoolean("true")).toBe(true);
    expect(parseStrictBoolean("FALSE")).toBe(false);
    expect(parseStrictBoolean("")).toBeUndefined();
    expect(parseStrictBoolean("yes")).toBe("yes");

    for (const raw of ["yes", "no", "on", "off", "2", "enabled"]) {
      const result = parseConfig({ ...VALID_PROD_ENV, ENABLE_API_DOCS: raw });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errors.some((error) => error.path === "ENABLE_API_DOCS")).toBe(true);
      }
    }
    // z.coerce.boolean() used to coerce the string "false" to true.
    const falseResult = parseConfig({ ...VALID_PROD_ENV, ENABLE_API_DOCS: "false" });
    expect(falseResult.success).toBe(true);
  });

  it("reports every production problem at once with actionable paths", () => {
    const result = parseConfig({
      NODE_ENV: "production",
      DATABASE_URL: "not-a-database-url",
      JWT_SECRET: "change_me_in_production_replace_with_a_32plus_char_secret",
      SOROBAN_RPC_URL: "http://localhost:8000",
      FRONTEND_URL: "http://localhost:3001",
      CORS_ORIGIN: "*",
      ENABLE_API_DOCS: "true",
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    const paths = result.errors.map((error) => error.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        "DATABASE_URL",
        "JWT_SECRET",
        "SOROBAN_RPC_URL",
        "FRONTEND_URL",
        "CORS_ORIGIN",
        "ESCROW_CONTRACT_ID",
        "DISPUTE_CONTRACT_ID",
        "REPUTATION_CONTRACT_ID",
        "USDC_CONTRACT_ID",
        "ENABLE_API_DOCS",
        "METRICS_TOKEN",
      ]),
    );
    const formatted = formatConfigErrors(result);
    expect(formatted).toContain("Invalid environment configuration:");
    expect(formatted).not.toContain("(env)");
    // Secrets must never be echoed back in diagnostics.
    expect(formatted).not.toContain("change_me_in_production");
  });

  it("rejects insecure or malformed production URLs and secrets", () => {
    expect(errorPaths({ ...VALID_PROD_ENV, JWT_SECRET: "dev-only-insecure-secret-change-me-please" })).toContain("JWT_SECRET");
    expect(errorPaths({ ...VALID_PROD_ENV, SOROBAN_RPC_URL: "http://rpc.example.com" })).toContain("SOROBAN_RPC_URL");
    expect(errorPaths({ ...VALID_PROD_ENV, CORS_ORIGIN: "http://app.example.com" })).toContain("CORS_ORIGIN");
    expect(errorPaths({ ...VALID_PROD_ENV, CORS_ORIGIN: "https://localhost:3001" })).toContain("CORS_ORIGIN");
    expect(errorPaths({ ...VALID_PROD_ENV, FRONTEND_URL: "" })).toContain("FRONTEND_URL");
    expect(errorPaths({ ...VALID_PROD_ENV, ALERT_WEBHOOK_URL: "http://hooks.example.com" })).toContain("ALERT_WEBHOOK_URL");
  });

  it("requires critical contract and asset pointers and valid formats", () => {
    expect(errorPaths({ ...VALID_PROD_ENV, ESCROW_CONTRACT_ID: "" })).toContain("ESCROW_CONTRACT_ID");
    expect(errorPaths({ ...VALID_PROD_ENV, ESCROW_CONTRACT_ID: "GNOTACONTRACT" })).toContain("ESCROW_CONTRACT_ID");
    expect(errorPaths({ ...VALID_PROD_ENV, XLM_CONTRACT_ID: "" })).not.toContain("XLM_CONTRACT_ID");
    expect(errorPaths({ ...VALID_PROD_ENV, USDC_CONTRACT_ID: "" })).toContain("USDC_CONTRACT_ID");
    expect(errorPaths({ ...VALID_PROD_ENV, DEFAULT_ASSET: "XLM", XLM_CONTRACT_ID: "" })).toContain("XLM_CONTRACT_ID");
  });

  it("rejects duplicate contract IDs across fields", () => {
    const result = parseConfig({
      ...VALID_PROD_ENV,
      USDC_CONTRACT_ID: VALID_PROD_ENV.XLM_CONTRACT_ID,
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errors.some((error) => /distinct/.test(error.message))).toBe(true);
    }
  });

  it("requires authenticated metrics in production and supports basic auth pairs", () => {
    const noMetrics = { ...VALID_PROD_ENV };
    delete (noMetrics as Record<string, string | undefined>).METRICS_TOKEN;
    expect(errorPaths(noMetrics)).toContain("METRICS_TOKEN");

    expect(errorPaths({ ...noMetrics, METRICS_USER: "prom" })).toContain("METRICS_USER");
    const basic = { ...noMetrics, METRICS_USER: "prom", METRICS_PASSWORD: "strong-password" };
    expect(parseConfig(basic).success).toBe(true);
  });

  it("forbids enabling API docs in production", () => {
    expect(errorPaths({ ...VALID_PROD_ENV, ENABLE_API_DOCS: "true" })).toContain("ENABLE_API_DOCS");
  });

  it("validates ports, URLs and boolean-ish SMTP configuration", () => {
    expect(errorPaths({ ...VALID_PROD_ENV, PORT: "70000" })).toContain("PORT");
    expect(errorPaths({ ...VALID_PROD_ENV, REDIS_URL: "http://redis.example.com" })).toContain("REDIS_URL");
    expect(errorPaths({ ...VALID_PROD_ENV, SMTP_HOST: "smtp.example.com" })).toContain("SMTP_FROM");
    expect(parseConfig({ ...VALID_PROD_ENV, SMTP_HOST: "smtp.example.com", SMTP_FROM: "noreply@example.com" }).success).toBe(true);
  });
});

import { z } from "zod";
import { StrKey } from "@stellar/stellar-sdk";
import { corsConfigError, parseList } from "./access";

/**
 * Environment-aware configuration schema (issue #558).
 *
 * `config.ts` parses `process.env` through this schema at import time and exits
 * non-zero with every problem listed. The separate export lets the preflight
 * CLI and tests validate arbitrary environments without touching the process
 * or leaking secret values.
 */

/** Parse a strict boolean environment variable. `true`/`false` only. */
export function parseStrictBoolean(raw: unknown): boolean | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "boolean") return raw;
  if (typeof raw !== "string") return undefined;
  const value = raw.trim().toLowerCase();
  if (value === "") return undefined;
  if (value === "true") return true;
  if (value === "false") return false;
  // Returning the original value lets zod report it as invalid; this matters
  // because z.coerce.boolean() treats "false" (and any non-empty string) as true.
  return raw as unknown as boolean;
}

const strictBoolean = (defaultValue: boolean) =>
  z.preprocess((value) => {
    const parsed = parseStrictBoolean(value);
    if (parsed !== undefined) return parsed;
    if (value === undefined || value === null) return undefined;
    if (typeof value === "string" && value.trim() === "") return undefined;
    return value;
  }, z.boolean().default(defaultValue));

const contractId = z
  .string()
  .default("")
  .refine((value) => value === "" || StrKey.isValidContract(value), {
    message: "must be a valid Stellar contract strkey (C...)",
  });

const assetSymbol = z.preprocess(
  (value) => {
    if (typeof value === "string") {
      const normalized = value.trim().toUpperCase();
      return normalized === "" ? undefined : normalized;
    }
    return value;
  },
  z.enum(["USDC", "XLM"]).default("USDC"),
);

const optionalHttpUrl = z.preprocess(
  (value) => (value === "" ? undefined : value),
  z.string().url().optional(),
);

const baseSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  DATABASE_URL: z
    .string()
    .min(1, "is required")
    .refine(
      (value) => /^postgres(ql)?:\/\//.test(value),
      "must be a PostgreSQL connection URL (postgres:// or postgresql://)",
    ),
  JWT_SECRET: z.string().min(32, "must be at least 32 characters"),
  STELLAR_NETWORK: z.enum(["testnet", "mainnet"]).default("testnet"),
  HORIZON_URL: optionalHttpUrl,
  SOROBAN_RPC_URL: z.string().url(),
  ESCROW_CONTRACT_ID: contractId,
  DISPUTE_CONTRACT_ID: contractId,
  REPUTATION_CONTRACT_ID: contractId,
  USDC_CONTRACT_ID: contractId,
  XLM_CONTRACT_ID: contractId,
  DEFAULT_ASSET: assetSymbol,
  INDEXER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(5000),
  AUTH_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
  REMINDER_HORIZON_HOURS: z.coerce.number().positive().default(48),
  ARBITRATOR_ADDRESSES: z.string().default(""),
  ARBITRATOR_PANEL_CACHE_TTL_MS: z.coerce.number().int().nonnegative().default(30_000),
  INDEXER_ADMIN_ADDRESSES: z.string().default(""),
  CORS_ORIGIN: z.string().default(""),
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  ALERT_WEBHOOK_URL: z.string().default(""),
  INDEXER_LAG_ALERT_THRESHOLD: z.coerce.number().int().positive().default(1000),
  DEAD_LETTER_ALERT_THRESHOLD: z.coerce.number().int().positive().default(10),
  DEAD_LETTER_RETRY_INTERVAL_MS: z.coerce.number().int().positive().default(300_000),
  DEAD_LETTER_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  // Indexer leader lease settings (issue #504).
  INDEXER_LEASE_TTL_MS: z.coerce.number().int().positive().default(30_000),
  INDEXER_LEASE_HEARTBEAT_MS: z.coerce.number().int().positive().default(10_000),
  // Reconciliation job settings (issue #503).
  RECONCILIATION_INTERVAL_MS: z.coerce.number().int().min(0).default(5 * 60 * 1000),
  RECONCILIATION_MAX_AGE_MS: z.coerce.number().int().positive().default(15 * 60 * 1000),
  RECONCILIATION_MISMATCH_ALERT_THRESHOLD: z.coerce.number().int().nonnegative().default(1),
  // SSE stream hardening (issue #510).
  SSE_TICKET_TTL_SECONDS: z.coerce.number().int().positive().default(60),
  SSE_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().positive().default(15_000),
  SSE_AUTH_REVALIDATION_INTERVAL_MS: z.coerce.number().int().positive().default(30_000),
  SSE_MAX_CONNECTIONS: z.coerce.number().int().positive().default(1000),
  SSE_MAX_CONNECTIONS_PER_USER: z.coerce.number().int().positive().default(5),
  SMTP_HOST: z.string().default(""),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_USER: z.string().default(""),
  SMTP_PASS: z.string().default(""),
  SMTP_FROM: z.string().default(""),
  SMTP_SECURE: z.enum(["true", "false"]).optional(),
  METRICS_USER: z.string().optional(),
  METRICS_PASSWORD: z.string().optional(),
  METRICS_TOKEN: z.string().optional(),
  // Explicit opt-in for unauthenticated metrics in local development only.
  ALLOW_UNAUTHENTICATED_METRICS: strictBoolean(false),
  CLEANUP_INTERVAL_MS: z.coerce.number().int().min(0).default(15 * 60 * 1000),
  // Cleanup retention policy (issue #554)
  CLEANUP_BATCH_SIZE: z.coerce.number().int().positive().default(500),
  WEBHOOK_DELIVERY_SUCCESS_RETENTION_DAYS: z.coerce.number().int().nonnegative().default(30),
  WEBHOOK_DELIVERY_DEAD_LETTER_RETENTION_DAYS: z.coerce.number().int().nonnegative().default(90),
  // Historical job archival scheduler (issue #553; 0 disables the worker)
  ARCHIVE_INTERVAL_MS: z.coerce.number().int().min(0).default(0),
  ARCHIVE_RETENTION_DAYS: z.coerce.number().int().positive().default(365),
  ARCHIVE_BATCH_SIZE: z.coerce.number().int().positive().default(50),
  ARCHIVE_DRY_RUN: strictBoolean(false),
  ARCHIVE_ENCRYPTION_KEY: z.string().optional(),
  DATABASE_POOL_SIZE: z.coerce.number().int().positive().default(10),
  DATABASE_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  REPLICA_URL: optionalHttpUrl,
  REPLICA_LAG_THRESHOLD_MS: z.coerce.number().int().positive().default(30_000),
  REDIS_URL: optionalHttpUrl,
  REDIS_SOCKET_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
  REDIS_SOCKET_RECONNECT_INTERVAL_MS: z.coerce.number().int().positive().default(1000),
  FRONTEND_URL: z.string().url().default("http://localhost:3001"),
  ENABLE_API_DOCS: strictBoolean(false),
  // SLO alerting (issue #560)
  SLO_ALERT_COOLDOWN_MS: z.coerce.number().int().nonnegative().default(15 * 60 * 1000),
  API_LATENCY_SLO_MS: z.coerce.number().int().positive().default(500),
  API_ERROR_RATE_SLO: z.coerce.number().min(0).max(1).default(0.01),
  WEBHOOK_FAILURE_SLO: z.coerce.number().min(0).max(1).default(0.05),
  WEB_VITALS_LCP_SLO_MS: z.coerce.number().int().positive().default(2500),
  WEB_VITALS_INP_SLO_MS: z.coerce.number().int().positive().default(200),
  WEB_VITALS_CLS_SLO: z.coerce.number().positive().default(0.1),
  WEB_VITALS_TTFB_SLO_MS: z.coerce.number().int().positive().default(800),
}).superRefine((env, ctx) => {
  const isProduction = env.NODE_ENV === "production";
  const issue = (path: (string | number)[], message: string) => {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
  };

  const corsMessage = corsConfigError(env.CORS_ORIGIN, env.NODE_ENV);
  if (corsMessage) issue(["CORS_ORIGIN"], corsMessage);

  // Strict boolean-like fields already reject anything other than true/false.

  // Basic metrics credential pairing always applies.
  if (Boolean(env.METRICS_USER) !== Boolean(env.METRICS_PASSWORD)) {
    issue(["METRICS_USER"], "METRICS_USER and METRICS_PASSWORD must be set together");
  }
  if (env.METRICS_TOKEN !== undefined && env.METRICS_TOKEN.trim() === "") {
    issue(["METRICS_TOKEN"], "must not be an empty string; leave it unset instead");
  }
  if (env.METRICS_USER !== undefined && env.METRICS_USER.trim() === "") {
    issue(["METRICS_USER"], "must not be an empty string; leave it unset instead");
  }
  if (env.METRICS_PASSWORD !== undefined && env.METRICS_PASSWORD.trim() === "") {
    issue(["METRICS_PASSWORD"], "must not be an empty string; leave it unset instead");
  }
  if (env.ALLOW_UNAUTHENTICATED_METRICS && isProduction) {
    issue(
      ["ALLOW_UNAUTHENTICATED_METRICS"],
      "must be false in production; unauthenticated metrics are only allowed in local development",
    );
  }

  // Contract ids must be distinct and the default payment asset must have a
  // configured SAC contract in every environment. Otherwise a fresh setup can
  // start "successfully" while job creation/build defaults point at an asset
  // with no token contract (issue #552).
  const contractFields: Array<[string, string]> = [
    ["ESCROW_CONTRACT_ID", env.ESCROW_CONTRACT_ID],
    ["DISPUTE_CONTRACT_ID", env.DISPUTE_CONTRACT_ID],
    ["REPUTATION_CONTRACT_ID", env.REPUTATION_CONTRACT_ID],
    ["USDC_CONTRACT_ID", env.USDC_CONTRACT_ID],
    ["XLM_CONTRACT_ID", env.XLM_CONTRACT_ID],
  ];
  const seenContracts = new Map<string, string>();
  for (const [field, value] of contractFields) {
    if (!value) continue;
    const previous = seenContracts.get(value);
    if (previous) {
      issue([field], `must be distinct from ${previous}; both are ${value}`);
    } else {
      seenContracts.set(value, field);
    }
  }

  const defaultAssetContractField =
    env.DEFAULT_ASSET === "USDC" ? "USDC_CONTRACT_ID" : "XLM_CONTRACT_ID";
  if (!env[defaultAssetContractField]) {
    issue(
      [defaultAssetContractField],
      `is required because DEFAULT_ASSET=${env.DEFAULT_ASSET}; configure the ${env.DEFAULT_ASSET} SAC contract or set DEFAULT_ASSET to a configured asset`,
    );
  }

  if (!isProduction) return;

  // --- Production-only fail-fast hardening -------------------------------
  const insecureSecretPatterns = [
    /change[_ -]?me/i,
    /dev[-_ ]?only/i,
    /test[_ -]?secret/i,
    /development[-_ ]?secret/i,
    /your[-_ ]?secret/i,
    /^secret$/i,
    /password/i,
  ];
  if (insecureSecretPatterns.some((pattern) => pattern.test(env.JWT_SECRET))) {
    issue(["JWT_SECRET"], "must not use a placeholder or development JWT secret in production");
  }
  if (new Set(env.JWT_SECRET).size < 8) {
    issue(["JWT_SECRET"], "must have enough character variety for production use");
  }

  const requireHttps = (field: keyof typeof env, value: string | undefined) => {
    if (!value) return;
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== "https:") {
        issue([field as string], "must use https in production");
      }
      if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
        issue([field as string], "must not point at localhost in production");
      }
    } catch {
      // Zod's url check already reports malformed values.
    }
  };

  requireHttps("SOROBAN_RPC_URL", env.SOROBAN_RPC_URL);
  requireHttps("HORIZON_URL", env.HORIZON_URL);
  requireHttps("FRONTEND_URL", env.FRONTEND_URL);
  requireHttps("ALERT_WEBHOOK_URL", env.ALERT_WEBHOOK_URL);

  for (const origin of parseList(env.CORS_ORIGIN)) {
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== "https:") {
        issue(["CORS_ORIGIN"], `origin ${origin} must use https in production`);
      }
      if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
        issue(["CORS_ORIGIN"], `origin ${origin} must not point at localhost in production`);
      }
    } catch {
      issue(["CORS_ORIGIN"], `origin ${origin} is not a valid URL`);
    }
  }

  // Critical contract pointers.
  for (const field of [
    "ESCROW_CONTRACT_ID",
    "DISPUTE_CONTRACT_ID",
    "REPUTATION_CONTRACT_ID",
  ] as const) {
    if (!env[field]) issue([field], "is required in production");
  }

  // Admin/arbitrator allowlists must not contain malformed addresses.
  for (const [field, raw] of [
    ["ARBITRATOR_ADDRESSES", env.ARBITRATOR_ADDRESSES],
    ["INDEXER_ADMIN_ADDRESSES", env.INDEXER_ADMIN_ADDRESSES],
  ] as const) {
    for (const address of parseList(raw)) {
      if (!StrKey.isValidEd25519PublicKey(address)) {
        issue([field], `contains invalid Stellar account address ${address}`);
      }
    }
  }

  if (env.ENABLE_API_DOCS) {
    issue(
      ["ENABLE_API_DOCS"],
      "must be false in production; public API docs/explorer are not allowed in production",
    );
  }

  const hasBasic = Boolean(env.METRICS_USER && env.METRICS_PASSWORD);
  const hasToken = Boolean(env.METRICS_TOKEN);
  if (!hasBasic && !hasToken) {
    issue(
      ["METRICS_TOKEN"],
      "metrics authentication is required in production: set METRICS_TOKEN or METRICS_USER + METRICS_PASSWORD",
    );
  }
  if (env.ALLOW_UNAUTHENTICATED_METRICS) {
    issue(
      ["ALLOW_UNAUTHENTICATED_METRICS"],
      "must be false in production; unauthenticated metrics are only allowed in local development",
    );
  }

  if (env.REDIS_URL) {
    try {
      const parsed = new URL(env.REDIS_URL);
      if (parsed.protocol !== "redis:" && parsed.protocol !== "rediss:") {
        issue(["REDIS_URL"], "must use redis:// or rediss://");
      }
    } catch {
      // URL validation above handles malformed values.
    }
  }

  if (env.SMTP_HOST && !env.SMTP_FROM) {
    issue(["SMTP_FROM"], "is required when SMTP_HOST is set");
  }
});

export type AppConfig = z.infer<typeof baseSchema>;

export interface ConfigValidationSuccess {
  success: true;
  data: AppConfig;
}

export interface ConfigValidationFailure {
  success: false;
  errors: Array<{ path: string; message: string }>;
  fieldErrors: Record<string, string[]>;
}

export type ConfigValidationResult = ConfigValidationSuccess | ConfigValidationFailure;

/** Validate an environment object without side effects. */
export function parseConfig(env: NodeJS.ProcessEnv | Record<string, unknown>): ConfigValidationResult {
  const result = baseSchema.safeParse(env);
  if (result.success) {
    return { success: true, data: result.data };
  }

  const flattened = result.error.flatten();
  const errors = result.error.issues.map((item) => ({
    path: item.path.length > 0 ? item.path.join(".") : "(env)",
    message: item.message,
  }));
  return {
    success: false,
    errors,
    fieldErrors: flattened.fieldErrors as Record<string, string[]>,
  };
}

/** Render every validation problem in one actionable, secret-free block. */
export function formatConfigErrors(result: ConfigValidationFailure): string {
  const lines = result.errors.map((error) => `  - ${error.path}: ${error.message}`);
  return [
    "Invalid environment configuration:",
    ...lines,
    `(${result.errors.length} problem${result.errors.length === 1 ? "" : "s"} found)`,
  ].join("\n");
}

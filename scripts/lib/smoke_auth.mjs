#!/usr/bin/env node
/**
 * SEP-53 challenge/auth smoke checks (issue #550).
 *
 * Exercises the real wallet login flow against a running backend:
 *   1. generate an ephemeral Stellar keypair (or use SMOKE_SECRET_KEY)
 *   2. request a single-use nonce from GET /api/users/challenge
 *   3. sign SHA256("Stellar Signed Message:\n" + nonce) per SEP-53
 *   4. exchange it at POST /api/users/auth for a bearer token
 *   5. authorize GET /api/users/me with the token and verify denial without it
 *   6. report-only validate the authenticated escrow/dispute build routes:
 *      valid payloads for a nonexistent job must stop at 404 and never submit
 *      a transaction or mutate the database.
 *
 * The token, signature, nonce and any secret key are never written to stdout
 * or stderr. Output is one line per check: `PASS|name|` or `FAIL|name|detail`.
 */
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "../..");
const require = createRequire(path.join(repoRoot, "backend", "package.json"));

const args = process.argv.slice(2);
function arg(name, fallback = "") {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] ? args[index + 1] : fallback;
}

const baseUrl = arg("--url").replace(/\/$/, "");
const timeoutMs = Number(arg("--timeout-ms", "10000"));
const skipBuilds = args.includes("--skip-builds");

const checks = [];
function record(ok, name, detail = "") {
  const clean = ok ? "" : String(detail).replace(/[\r\n|]+/g, " ").trim().slice(0, 300);
  checks.push({ ok, name, detail: clean });
}
function emit() {
  for (const check of checks) {
    console.log(`${check.ok ? "PASS" : "FAIL"}|${check.name}|${check.detail}`);
  }
  process.exitCode = checks.some((check) => !check.ok) ? 1 : 0;
}

if (!baseUrl) {
  record(false, "Auth smoke configuration", "missing --url");
  emit();
  process.exit();
}

let Keypair;
try {
  ({ Keypair } = require("@stellar/stellar-sdk"));
} catch {
  record(
    false,
    "Stellar SDK available for SEP-53 signing",
    "run npm ci in backend/ so @stellar/stellar-sdk is installed",
  );
  emit();
  process.exit();
}

async function request(method, route, options = {}) {
  const headers = { Accept: "application/json", ...(options.headers ?? {}) };
  let body;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, json, text };
}

async function main() {
  let keypair;
  try {
    keypair = process.env.SMOKE_SECRET_KEY
      ? Keypair.fromSecret(process.env.SMOKE_SECRET_KEY)
      : Keypair.random();
  } catch {
    record(false, "Smoke signer keypair", "SMOKE_SECRET_KEY is not a valid Stellar secret key");
    return;
  }
  const address = keypair.publicKey();

  let challenge;
  try {
    challenge = await request(
      "GET",
      `/api/users/challenge?address=${encodeURIComponent(address)}`,
    );
  } catch (err) {
    record(false, "SEP-53 challenge request", `request failed: ${err?.message ?? "network error"}`);
    return;
  }
  const nonce =
    typeof challenge.json?.nonce === "string" ? challenge.json.nonce.trim() : "";
  const cacheControl = challenge.headers.get("cache-control") ?? "";
  record(
    challenge.status === 200 && nonce.length > 0,
    "GET /api/users/challenge returns a single-use nonce",
    challenge.status === 200 ? "response missing nonce" : `HTTP ${challenge.status}`,
  );
  record(
    /no-store/i.test(cacheControl),
    "Challenge response is not cacheable",
    `Cache-Control: ${cacheControl || "(missing)"}`,
  );
  if (challenge.status !== 200 || !nonce) return;

  const messageHash = createHash("sha256")
    .update(Buffer.from(`Stellar Signed Message:\n${nonce}`, "utf8"))
    .digest();
  const signature = keypair.sign(messageHash).toString("base64");

  let auth;
  try {
    auth = await request("POST", "/api/users/auth", {
      headers: { "Idempotency-Key": randomUUID() },
      body: { address, signature, nonce },
    });
  } catch (err) {
    record(false, "POST /api/users/auth exchanges a SEP-53 signature for a session", `request failed: ${err?.message ?? "network error"}`);
    return;
  }
  const token = typeof auth.json?.token === "string" ? auth.json.token : "";
  const userAddress = auth.json?.user?.stellarAddress;
  record(
    auth.status === 200 && token.length > 0 && userAddress === address,
    "POST /api/users/auth exchanges a SEP-53 signature for a session",
    auth.status === 200 ? "success response missing token or user address" : `HTTP ${auth.status}`,
  );
  if (auth.status !== 200 || !token) return;

  let anonymous;
  try {
    anonymous = await request("GET", "/api/users/me");
  } catch (err) {
    record(false, "Protected endpoint rejects missing credentials", `request failed: ${err?.message ?? "network error"}`);
  }
  if (anonymous) {
    record(
      anonymous.status === 401,
      "Protected endpoint rejects missing credentials",
      `expected HTTP 401, got HTTP ${anonymous.status}`,
    );
  }

  let me;
  try {
    me = await request("GET", "/api/users/me", {
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch (err) {
    record(false, "Bearer session authorizes GET /api/users/me", `request failed: ${err?.message ?? "network error"}`);
    return;
  }
  record(
    me.status === 200 && me.json?.stellarAddress === address,
    "Bearer session authorizes GET /api/users/me",
    me.status === 200
      ? "authenticated profile did not match the smoke signer"
      : `HTTP ${me.status}`,
  );
  if (skipBuilds) return;

  const authHeaders = { Authorization: `Bearer ${token}` };
  const expiry = Math.floor(Date.now() / 1000) + 3600;
  let escrowBuild;
  try {
    escrowBuild = await request("POST", "/api/escrow/build/create", {
      headers: authHeaders,
      body: {
        jobId: `smoke-report-only-${randomUUID()}`,
        freelancerAddress: address,
        expiryTimestamp: expiry,
      },
    });
  } catch (err) {
    record(false, "Escrow build route authorizes and validates without submitting", `request failed: ${err?.message ?? "network error"}`);
  }
  if (escrowBuild) {
    record(
      escrowBuild.status === 404,
      "Escrow build route authorizes and validates without submitting",
      `expected report-only 404 for a nonexistent job, got HTTP ${escrowBuild.status}`,
    );
  }

  let disputeBuild;
  try {
    disputeBuild = await request("POST", "/api/disputes", {
      headers: authHeaders,
      body: {
        jobId: `smoke-report-only-${randomUUID()}`,
        reason: "Smoke test report-only validation with a nonexistent job",
      },
    });
  } catch (err) {
    record(false, "Dispute build route authorizes and validates without submitting", `request failed: ${err?.message ?? "network error"}`);
  }
  if (disputeBuild) {
    record(
      disputeBuild.status === 404,
      "Dispute build route authorizes and validates without submitting",
      `expected report-only 404 for a nonexistent job, got HTTP ${disputeBuild.status}`,
    );
  }
}

main()
  .catch((err) => {
    record(false, "Auth smoke checks", `unexpected error: ${err?.message ?? "unknown"}`);
  })
  .finally(() => {
    emit();
  });

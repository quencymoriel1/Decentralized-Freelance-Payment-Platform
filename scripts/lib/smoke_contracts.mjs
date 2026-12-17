#!/usr/bin/env node
/**
 * Read-only Soroban contract readiness checks for scripts/smoke_test.sh (#550).
 *
 * Simulates view calls only (no signing, no submission) and compares on-chain
 * pointers, admin/panel safety settings and asset metadata against the
 * deployment manifest and/or backend env file. Secrets from the env file are
 * never read or printed; only public contract/account identifiers appear in
 * diagnostics. Output: `PASS|name|` or `FAIL|name|detail`.
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "../..");
const require = createRequire(path.join(repoRoot, "backend", "package.json"));
const { CANONICAL_TESTNET } = await import("./canonical-assets.mjs");

const SIMULATION_ONLY_SOURCE =
  "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
const MAINNET_PASSPHRASE = "Public Global Stellar Network ; September 2015";

const args = process.argv.slice(2);
function arg(name, fallback = "") {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] ? args[index + 1] : fallback;
}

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

function parseEnvFile(file) {
  const env = {};
  if (!file || !existsSync(file)) return env;
  for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

const manifestFile = arg("--manifest");
const envFile = arg("--env-file");
let manifest = null;
try {
  if (manifestFile && existsSync(manifestFile)) {
    manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  }
} catch (err) {
  record(false, "Deployment manifest readable", `invalid JSON: ${err.message}`);
  emit();
  process.exit();
}
const env = parseEnvFile(envFile);

function pick(...values) {
  return values.find((value) => typeof value === "string" && value.trim().length > 0) ?? "";
}

const network = pick(arg("--network"), manifest?.network, env.STELLAR_NETWORK, "testnet");
let passphrase = pick(
  arg("--network-passphrase"),
  manifest?.network_passphrase,
  network === "mainnet" ? MAINNET_PASSPHRASE : TESTNET_PASSPHRASE,
);
if (network === "mainnet") passphrase = MAINNET_PASSPHRASE;
if (network === "testnet") passphrase = TESTNET_PASSPHRASE;

const rpcUrl = pick(
  arg("--rpc-url"),
  process.env.SMOKE_RPC_URL,
  env.SOROBAN_RPC_URL,
  manifest?.rpc_url,
  network === "mainnet"
    ? "https://soroban-mainnet.stellar.org"
    : CANONICAL_TESTNET.rpcUrl,
);

const ids = {
  escrow: pick(
    arg("--escrow"),
    process.env.SMOKE_ESCROW_CONTRACT_ID,
    env.ESCROW_CONTRACT_ID,
    manifest?.escrow_contract_id,
  ),
  dispute: pick(
    arg("--dispute"),
    process.env.SMOKE_DISPUTE_CONTRACT_ID,
    env.DISPUTE_CONTRACT_ID,
    manifest?.dispute_contract_id,
  ),
  reputation: pick(
    arg("--reputation"),
    process.env.SMOKE_REPUTATION_CONTRACT_ID,
    env.REPUTATION_CONTRACT_ID,
    manifest?.reputation_contract_id,
  ),
  usdc: pick(
    arg("--usdc"),
    process.env.SMOKE_USDC_CONTRACT_ID,
    env.USDC_CONTRACT_ID,
    manifest?.usdc_contract_id,
    manifest?.assets?.USDC?.contract_id,
  ),
  xlm: pick(
    arg("--xlm"),
    process.env.SMOKE_XLM_CONTRACT_ID,
    env.XLM_CONTRACT_ID,
    manifest?.xlm_contract_id,
    manifest?.assets?.XLM?.contract_id,
  ),
};

const config = manifest?.config ?? {};
const escrowConfig = config.escrow ?? {};
const disputeConfig = config.dispute ?? {};
const reputationConfig = config.reputation ?? {};

const expectedArbitrators = Array.isArray(disputeConfig.arbitrators)
  ? disputeConfig.arbitrators.map(String)
  : (env.ARBITRATOR_ADDRESSES ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);

const expectedAssets = {};
for (const [symbol, contractId] of [
  ["USDC", ids.usdc],
  ["XLM", ids.xlm],
]) {
  if (!contractId) continue;
  const metadata = manifest?.assets?.[symbol];
  expectedAssets[symbol] = {
    contractId,
    symbol: metadata?.symbol,
    decimals: metadata?.decimals,
  };
}

let sdk;
try {
  sdk = require("@stellar/stellar-sdk");
} catch {
  record(
    false,
    "Stellar SDK available for on-chain contract reads",
    "run npm ci in backend/ so @stellar/stellar-sdk is installed",
  );
  emit();
  process.exit();
}
const {
  Account,
  BASE_FEE,
  Contract,
  SorobanRpc,
  TransactionBuilder,
  scValToNative,
} = sdk;

const server = new SorobanRpc.Server(rpcUrl);

async function readView(contractId, method) {
  const tx = new TransactionBuilder(new Account(SIMULATION_ONLY_SOURCE, "0"), {
    fee: BASE_FEE,
    networkPassphrase: passphrase,
  })
    .addOperation(new Contract(contractId).call(method))
    .setTimeout(30)
    .build();
  const simulation = await server.simulateTransaction(tx);
  if (SorobanRpc.Api.isSimulationSuccess(simulation) && simulation.result) {
    return scValToNative(simulation.result.retval);
  }
  throw new Error(
    SorobanRpc.Api.isSimulationError(simulation)
      ? simulation.error
      : "simulation returned no result",
  );
}

function sameValue(actual, expected) {
  return String(actual) === String(expected);
}

async function expectRead(contractId, method, name, verify) {
  if (!contractId) {
    record(false, name, "contract id is not configured");
    return;
  }
  try {
    const value = await readView(contractId, method);
    if (verify) {
      const problem = verify(value);
      if (problem) {
        record(false, name, problem);
        return;
      }
    }
    record(true, name);
  } catch (err) {
    record(false, name, `${method}: ${err?.message ?? "read failed"}`);
  }
}

async function main() {
  try {
    const ledger = await server.getLatestLedger();
    record(
      Number(ledger?.sequence) > 0,
      `Soroban RPC reachable at ${rpcUrl}`,
      `unexpected latest ledger response`,
    );
  } catch (err) {
    record(false, `Soroban RPC reachable at ${rpcUrl}`, err?.message ?? "RPC unreachable");
    return;
  }

  if (!ids.escrow && !ids.dispute && !ids.reputation) {
    record(false, "Contract configuration present for on-chain checks", "no contract IDs resolved");
    return;
  }

  await expectRead(ids.escrow, "dispute_contract", "Escrow points at the configured dispute contract", (value) =>
    !ids.dispute || sameValue(value, ids.dispute)
      ? ""
      : `escrow.dispute_contract is ${value}, expected ${ids.dispute}`,
  );
  if (escrowConfig.dispute_timeout_seconds !== undefined) {
    await expectRead(ids.escrow, "dispute_timeout_seconds", "Escrow dispute timelock matches the manifest", (value) =>
      sameValue(value, escrowConfig.dispute_timeout_seconds)
        ? ""
        : `escrow.dispute_timeout_seconds is ${value}, expected ${escrowConfig.dispute_timeout_seconds}`,
    );
  } else {
    await expectRead(ids.escrow, "dispute_timeout_seconds", "Escrow dispute timelock is readable");
  }
  if (escrowConfig.dispute_bond !== undefined) {
    await expectRead(ids.escrow, "dispute_bond", "Escrow dispute bond matches the manifest", (value) =>
      sameValue(value, escrowConfig.dispute_bond)
        ? ""
        : `escrow.dispute_bond is ${value}, expected ${escrowConfig.dispute_bond}`,
    );
  } else {
    await expectRead(ids.escrow, "dispute_bond", "Escrow dispute bond is readable");
  }
  if (escrowConfig.max_active_disputes !== undefined) {
    await expectRead(ids.escrow, "max_active_disputes", "Escrow active-dispute limit matches the manifest", (value) =>
      sameValue(value, escrowConfig.max_active_disputes)
        ? ""
        : `escrow.max_active_disputes is ${value}, expected ${escrowConfig.max_active_disputes}`,
    );
  } else {
    await expectRead(ids.escrow, "max_active_disputes", "Escrow active-dispute limit is readable");
  }
  if (escrowConfig.paused !== undefined) {
    await expectRead(ids.escrow, "is_paused", "Escrow pause state matches the manifest", (value) =>
      Boolean(value) === Boolean(escrowConfig.paused)
        ? ""
        : `escrow.is_paused is ${Boolean(value)}, expected ${Boolean(escrowConfig.paused)}`,
    );
  } else {
    await expectRead(ids.escrow, "is_paused", "Escrow pause state is readable");
  }
  const escrowAdmin = pick(escrowConfig.admin, manifest?.admin);
  await expectRead(ids.escrow, "get_admin", "Escrow admin is readable and matches", (value) =>
    !escrowAdmin || sameValue(value, escrowAdmin)
      ? ""
      : `escrow.get_admin is ${value}, expected ${escrowAdmin}`,
  );

  await expectRead(ids.dispute, "arbitrators", "Dispute panel is readable", (value) => {
    if (!Array.isArray(value)) return "dispute.arbitrators did not return a list";
    if (value.length === 0) return "dispute.arbitrators is empty";
    if (expectedArbitrators.length > 0) {
      const actual = value.map(String).sort();
      const expected = [...expectedArbitrators].sort();
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        return `dispute panel is [${actual.join(", ")}], expected [${expected.join(", ")}]`;
      }
    }
    return "";
  });
  await expectRead(ids.dispute, "threshold", "Dispute approval threshold is valid", (value) => {
    const threshold = Number(value);
    if (!Number.isInteger(threshold) || threshold < 1) {
      return `dispute.threshold is ${value}, expected a positive integer`;
    }
    if (disputeConfig.threshold !== undefined && threshold !== Number(disputeConfig.threshold)) {
      return `dispute.threshold is ${threshold}, expected ${disputeConfig.threshold}`;
    }
    return "";
  });
  if (disputeConfig.panel_version !== undefined) {
    await expectRead(ids.dispute, "panel_version", "Dispute panel version matches the manifest", (value) =>
      sameValue(value, disputeConfig.panel_version)
        ? ""
        : `dispute.panel_version is ${value}, expected ${disputeConfig.panel_version}`,
    );
  } else {
    await expectRead(ids.dispute, "panel_version", "Dispute panel version is readable");
  }
  if (disputeConfig.paused !== undefined) {
    await expectRead(ids.dispute, "is_paused", "Dispute pause state matches the manifest", (value) =>
      Boolean(value) === Boolean(disputeConfig.paused)
        ? ""
        : `dispute.is_paused is ${Boolean(value)}, expected ${Boolean(disputeConfig.paused)}`,
    );
  } else {
    await expectRead(ids.dispute, "is_paused", "Dispute pause state is readable");
  }
  const disputeAdmin = pick(disputeConfig.admin, manifest?.admin);
  await expectRead(ids.dispute, "get_admin", "Dispute admin is readable and matches", (value) =>
    !disputeAdmin || sameValue(value, disputeAdmin)
      ? ""
      : `dispute.get_admin is ${value}, expected ${disputeAdmin}`,
  );

  await expectRead(ids.reputation, "escrow_contract", "Reputation points at the configured escrow contract", (value) =>
    !ids.escrow || sameValue(value, ids.escrow)
      ? ""
      : `reputation.escrow_contract is ${value}, expected ${ids.escrow}`,
  );
  const reputationAdmin = pick(reputationConfig.admin, manifest?.admin);
  await expectRead(ids.reputation, "get_admin", "Reputation admin is readable and matches", (value) =>
    !reputationAdmin || sameValue(value, reputationAdmin)
      ? ""
      : `reputation.get_admin is ${value}, expected ${reputationAdmin}`,
  );

  for (const [symbol, asset] of Object.entries(expectedAssets)) {
    await expectRead(asset.contractId, "symbol", `${symbol} SAC symbol matches expected metadata`, (value) => {
      const actual = String(value);
      if (asset.symbol !== undefined && asset.symbol !== null) {
        return sameValue(actual, asset.symbol)
          ? ""
          : `${symbol} SAC symbol is ${actual}, expected ${asset.symbol}`;
      }
      if (symbol === "USDC" && actual !== "USDC") {
        return `USDC SAC symbol is ${actual}, expected USDC`;
      }
      if (symbol === "XLM" && !["native", "XLM"].includes(actual)) {
        return `XLM SAC symbol is ${actual}, expected native`;
      }
      return "";
    });
    await expectRead(asset.contractId, "decimals", `${symbol} SAC decimals match expected metadata`, (value) => {
      const decimals = Number(value);
      if (!Number.isInteger(decimals) || decimals < 0) {
        return `${symbol} SAC decimals is ${value}, expected a non-negative integer`;
      }
      if (asset.decimals !== undefined && decimals !== Number(asset.decimals)) {
        return `${symbol} SAC decimals is ${decimals}, expected ${asset.decimals}`;
      }
      return "";
    });
  }
}

main()
  .catch((err) => {
    record(false, "On-chain contract readiness", `unexpected error: ${err?.message ?? "unknown"}`);
  })
  .finally(() => {
    emit();
  });

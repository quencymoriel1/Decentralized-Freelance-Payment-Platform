#!/usr/bin/env node
/**
 * Verify a deployment manifest offline (issue #549).
 *
 * Usage:
 *   node scripts/verify_deployment.mjs --manifest deployments/testnet.json
 *   node scripts/verify_deployment.mjs --manifest deployments/testnet.example.json \
 *     --profile testnet --require-evidence
 *
 * Validates schema, Stellar strkeys, canonical testnet asset metadata,
 * cross-pointer consistency, and (when required) complete reproducible
 * evidence: source commit/dirty state, toolchain versions, wasm paths and
 * SHA-256 digests, and transaction hashes/ledgers.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CANONICAL_TESTNET } from "./lib/canonical-assets.mjs";

const CONTRACT_RE = /^C[A-Z2-7]{55}$/;
const ACCOUNT_RE = /^G[A-Z2-7]{55}$/;
const TX_HASH_RE = /^[0-9a-f]{64}$/;
const GIT_COMMIT_RE = /^[0-9a-f]{40}$/;

function isContractId(value) {
  return typeof value === "string" && CONTRACT_RE.test(value);
}

function validateDeploymentRecord(record, options = {}) {
  const errors = [];
  const warnings = [];
  const profile = options.profile ?? "";
  const requireEvidence = Boolean(options.requireEvidence);
  const wasmDir = options.wasmDir ?? "";

  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return { errors: ["manifest must be a JSON object"], warnings };
  }

  if (record.schema_version !== 2) {
    errors.push(`schema_version: expected 2, got ${JSON.stringify(record.schema_version)}`);
  }

  const expectedNetwork = profile === "testnet" ? "testnet" : "testnet";
  if (record.network !== expectedNetwork) {
    errors.push(`network: expected ${expectedNetwork}, got ${JSON.stringify(record.network)}`);
  }
  if (record.network === "testnet") {
    if (record.network_passphrase !== CANONICAL_TESTNET.networkPassphrase) {
      errors.push("network_passphrase: does not match Stellar testnet passphrase");
    }
    if (record.rpc_url !== CANONICAL_TESTNET.rpcUrl) {
      errors.push(`rpc_url: expected ${CANONICAL_TESTNET.rpcUrl}, got ${record.rpc_url}`);
    }
    if (record.horizon_url !== CANONICAL_TESTNET.horizonUrl) {
      errors.push(`horizon_url: expected ${CANONICAL_TESTNET.horizonUrl}, got ${record.horizon_url}`);
    }
  }

  if (!ACCOUNT_RE.test(String(record.admin ?? ""))) {
    errors.push("admin: must be a valid Stellar account strkey (G...)");
  }

  const contractFields = [
    ["escrow_contract_id", "ESCROW_CONTRACT_ID"],
    ["dispute_contract_id", "DISPUTE_CONTRACT_ID"],
    ["reputation_contract_id", "REPUTATION_CONTRACT_ID"],
    ["usdc_contract_id", "USDC_CONTRACT_ID"],
    ["xlm_contract_id", "XLM_CONTRACT_ID"],
  ];
  const seen = new Map();
  for (const [field] of contractFields) {
    const value = String(record[field] ?? "");
    if (!isContractId(value)) {
      errors.push(`${field}: must be a valid contract strkey (C...)`);
      continue;
    }
    if (seen.has(value)) {
      errors.push(`${field}: duplicates ${seen.get(value)} (${value})`);
    } else {
      seen.set(value, field);
    }
  }

  const defaultAsset = String(record.default_asset ?? "").toUpperCase();
  if (!["USDC", "XLM"].includes(defaultAsset)) {
    errors.push(`default_asset: must be USDC or XLM, got ${JSON.stringify(record.default_asset)}`);
  }

  const assets = record.assets;
  if (!assets || typeof assets !== "object" || Array.isArray(assets)) {
    errors.push("assets: missing asset metadata map");
  } else {
    for (const symbol of ["USDC", "XLM"]) {
      const meta = assets[symbol];
      if (!meta || typeof meta !== "object") {
        errors.push(`assets.${symbol}: missing metadata`);
        continue;
      }
      const topLevel = symbol === "USDC" ? record.usdc_contract_id : record.xlm_contract_id;
      if (!isContractId(String(meta.contract_id ?? ""))) {
        errors.push(`assets.${symbol}.contract_id: must be a valid contract strkey (C...)`);
      } else if (topLevel && meta.contract_id !== topLevel) {
        errors.push(`assets.${symbol}.contract_id: ${meta.contract_id} does not match top-level ${topLevel}`);
      }
      if (typeof meta.symbol !== "string" || meta.symbol.length === 0) {
        errors.push(`assets.${symbol}.symbol: must be a non-empty string`);
      }
      if (!Number.isInteger(meta.decimals) || meta.decimals < 0) {
        errors.push(`assets.${symbol}.decimals: must be a non-negative integer`);
      }
    }
    if (defaultAsset && assets[defaultAsset]) {
      const defaultContract = assets[defaultAsset].contract_id;
      const configuredDefault =
        defaultAsset === "USDC" ? record.usdc_contract_id : record.xlm_contract_id;
      if (defaultContract !== configuredDefault) {
        errors.push(
          `default_asset ${defaultAsset}: assets.${defaultAsset}.contract_id must equal the configured default asset contract`,
        );
      }
    }
  }

  if (profile === "testnet" || record.network === "testnet") {
    for (const [symbol, canonical] of Object.entries(CANONICAL_TESTNET.assets)) {
      const meta = assets?.[symbol];
      if (!meta) continue;
      if (meta.contract_id !== canonical.contractId) {
        errors.push(
          `assets.${symbol}.contract_id: expected canonical testnet SAC ${canonical.contractId}, got ${meta.contract_id}`,
        );
      }
      if (Number(meta.decimals) !== canonical.decimals) {
        errors.push(
          `assets.${symbol}.decimals: expected ${canonical.decimals}, got ${meta.decimals}`,
        );
      }
      if (symbol === "USDC" && meta.symbol !== "USDC") {
        errors.push(`assets.USDC.symbol: expected USDC, got ${meta.symbol}`);
      }
      if (symbol === "XLM" && !["native", "XLM"].includes(String(meta.symbol))) {
        errors.push(`assets.XLM.symbol: expected native or XLM, got ${meta.symbol}`);
      }
    }
    if (profile === "testnet" && defaultAsset !== CANONICAL_TESTNET.defaultAsset) {
      errors.push(
        `default_asset: testnet profile expects ${CANONICAL_TESTNET.defaultAsset}, got ${defaultAsset}`,
      );
    }
  }

  const config = record.config;
  if (!config || typeof config !== "object") {
    errors.push("config: missing on-chain configuration record");
  } else {
    const escrow = config.escrow ?? {};
    const dispute = config.dispute ?? {};
    const reputation = config.reputation ?? {};
    for (const [name, section] of [
      ["config.escrow", escrow],
      ["config.dispute", dispute],
      ["config.reputation", reputation],
    ]) {
      if (section.admin !== record.admin) {
        errors.push(`${name}.admin: must equal manifest admin ${record.admin}`);
      }
    }
    if (escrow.dispute_contract !== record.dispute_contract_id) {
      errors.push("config.escrow.dispute_contract: must equal dispute_contract_id");
    }
    if (reputation.escrow_contract !== record.escrow_contract_id) {
      errors.push("config.reputation.escrow_contract: must equal escrow_contract_id");
    }
    if (!Number.isInteger(escrow.dispute_timeout_seconds) || escrow.dispute_timeout_seconds <= 0) {
      errors.push("config.escrow.dispute_timeout_seconds: must be a positive integer");
    }
    try {
      if (BigInt(escrow.dispute_bond ?? "-1") < 0n) {
        errors.push("config.escrow.dispute_bond: must be a non-negative integer string");
      }
    } catch {
      errors.push("config.escrow.dispute_bond: must be an integer string");
    }
    if (!Number.isInteger(escrow.max_active_disputes) || escrow.max_active_disputes < 0) {
      errors.push("config.escrow.max_active_disputes: must be a non-negative integer");
    }
    if (typeof escrow.paused !== "boolean") {
      errors.push("config.escrow.paused: must be a boolean");
    }
    if (typeof dispute.paused !== "boolean") {
      errors.push("config.dispute.paused: must be a boolean");
    }
    if (!Array.isArray(dispute.arbitrators) || dispute.arbitrators.length === 0) {
      errors.push("config.dispute.arbitrators: must be a non-empty address array");
    } else for (const arbitrator of dispute.arbitrators) {
      if (!ACCOUNT_RE.test(String(arbitrator))) {
        errors.push(`config.dispute.arbitrators: invalid Stellar account ${arbitrator}`);
      }
    }
    if (!Number.isInteger(dispute.threshold) || dispute.threshold < 1) {
      errors.push("config.dispute.threshold: must be a positive integer");
    } else if (Array.isArray(dispute.arbitrators) && dispute.threshold > dispute.arbitrators.length) {
      errors.push("config.dispute.threshold: must not exceed the panel size");
    }
    if (!Number.isInteger(dispute.panel_version) || dispute.panel_version < 0) {
      errors.push("config.dispute.panel_version: must be a non-negative integer");
    }
    if (config.default_asset && config.default_asset !== defaultAsset) {
      errors.push("config.default_asset: must equal top-level default_asset");
    }
  }

  const deployment = record.deployment;
  const evidenceComplete = deployment?.evidence_status === "complete";
  const strictEvidence = requireEvidence || evidenceComplete;
  const evidenceIssue = (message) => {
    if (strictEvidence) errors.push(message);
    else warnings.push(`legacy evidence: ${message}`);
  };
  if (!deployment || typeof deployment !== "object") {
    errors.push("deployment: missing deployment evidence");
  } else {
    if (!GIT_COMMIT_RE.test(String(deployment.source_commit ?? ""))) {
      evidenceIssue("deployment.source_commit: must be a 40-character git commit SHA");
    }
    if (typeof deployment.source_dirty !== "boolean") {
      evidenceIssue("deployment.source_dirty: must be a boolean");
    }
    const toolchain = deployment.toolchain ?? {};
    for (const field of ["rustc", "cargo", "stellar_cli", "soroban_sdk"]) {
      if (typeof toolchain[field] !== "string" || toolchain[field].trim() === "") {
        evidenceIssue(`deployment.toolchain.${field}: must be a non-empty version string`);
      }
    }
    const wasm = deployment.wasm ?? {};
    for (const name of ["escrow", "dispute", "reputation"]) {
      const artifact = wasm[name];
      if (!artifact || typeof artifact !== "object") {
        errors.push(`deployment.wasm.${name}: missing wasm artifact record`);
        continue;
      }
      if (typeof artifact.path !== "string" || !artifact.path.endsWith(".wasm")) {
        errors.push(`deployment.wasm.${name}.path: must point to a .wasm file`);
      }
      if (!TX_HASH_RE.test(String(artifact.sha256 ?? ""))) {
        evidenceIssue(`deployment.wasm.${name}.sha256: must be a 64-character hex digest`);
      } else if (wasmDir && typeof artifact.path === "string") {
        const candidate = existsSync(path.resolve(wasmDir, path.basename(artifact.path)))
          ? path.resolve(wasmDir, path.basename(artifact.path))
          : path.resolve(options.repoRoot ?? process.cwd(), artifact.path);
        if (!existsSync(candidate)) {
          errors.push(`deployment.wasm.${name}: wasm file not found at ${artifact.path}`);
        } else {
          const digest = createHash("sha256").update(readFileSync(candidate)).digest("hex");
          if (digest !== artifact.sha256) {
            errors.push(
              `deployment.wasm.${name}.sha256: file digest ${digest} does not match ${artifact.sha256}`,
            );
          }
        }
      }
    }
    const transactions = deployment.transactions ?? {};
    for (const phase of ["deploy", "init"]) {
      for (const name of ["escrow", "dispute", "reputation"]) {
        const entry = transactions[phase]?.[name];
        if (!entry || typeof entry !== "object") {
          errors.push(`deployment.transactions.${phase}.${name}: missing transaction evidence`);
          continue;
        }
        if (!TX_HASH_RE.test(String(entry.hash ?? ""))) {
          evidenceIssue(`deployment.transactions.${phase}.${name}.hash: must be a 64-character hex hash`);
        }
        if (!Number.isInteger(entry.ledger) || entry.ledger <= 0) {
          evidenceIssue(`deployment.transactions.${phase}.${name}.ledger: must be a positive ledger number`);
        }
      }
    }
    if (!transactions.configure || typeof transactions.configure !== "object") {
      errors.push("deployment.transactions.configure: missing configuration transaction evidence");
    } else {
      for (const [name, entry] of Object.entries(transactions.configure)) {
        if (!entry || typeof entry !== "object") {
          errors.push(`deployment.transactions.configure.${name}: invalid transaction evidence`);
          continue;
        }
        if (!TX_HASH_RE.test(String(entry.hash ?? ""))) {
          evidenceIssue(`deployment.transactions.configure.${name}.hash: must be a 64-character hex hash`);
        }
        if (!Number.isInteger(entry.ledger) || entry.ledger <= 0) {
          evidenceIssue(`deployment.transactions.configure.${name}.ledger: must be a positive ledger number`);
        }
      }
    }
    if (!evidenceComplete) {
      const message = `deployment.evidence_status: must be "complete" (got ${JSON.stringify(deployment.evidence_status)})`;
      if (requireEvidence) errors.push(message);
      else warnings.push(`${message}; this manifest is legacy/incomplete evidence`);
    }
  }

  return { errors, warnings };
}

function parseArgs(argv) {
  const args = {
    manifest: "deployments/testnet.json",
    profile: "",
    requireEvidence: false,
    wasmDir: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--manifest" && argv[i + 1]) args.manifest = argv[++i];
    else if (arg === "--profile" && argv[i + 1]) args.profile = argv[++i];
    else if (arg === "--wasm-dir" && argv[i + 1]) args.wasmDir = argv[++i];
    else if (arg === "--require-evidence") args.requireEvidence = true;
    else if (arg === "-h" || arg === "--help") args.help = true;
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      "Usage: node scripts/verify_deployment.mjs --manifest <file> [--profile testnet|local] [--require-evidence] [--wasm-dir <dir>]",
    );
    return 0;
  }
  if (args.profile && !["testnet", "local"].includes(args.profile)) {
    console.error(`verify_deployment: unknown profile ${args.profile}`);
    return 1;
  }
  if (!existsSync(args.manifest)) {
    console.error(`verify_deployment: manifest not found: ${args.manifest}`);
    return 1;
  }
  let record;
  try {
    record = JSON.parse(readFileSync(args.manifest, "utf8"));
  } catch (err) {
    console.error(`verify_deployment: invalid JSON in ${args.manifest}: ${err.message}`);
    return 1;
  }
  const { errors, warnings } = validateDeploymentRecord(record, {
    profile: args.profile,
    requireEvidence: args.requireEvidence,
    wasmDir: args.wasmDir,
    repoRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  });
  for (const warning of warnings) console.warn(`WARN: ${warning}`);
  if (errors.length > 0) {
    console.error(`Deployment manifest invalid (${errors.length} problem${errors.length === 1 ? "" : "s"}):`);
    for (const error of errors) console.error(`  - ${error}`);
    return 1;
  }
  console.log(
    `Deployment manifest OK: ${args.manifest} (${record.network}, ${record.default_asset}, evidence=${record.deployment?.evidence_status ?? "missing"})`,
  );
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("verify_deployment.mjs")) {
  process.exit(main());
}

export { validateDeploymentRecord };

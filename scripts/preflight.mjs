#!/usr/bin/env node
/**
 * Offline deployment/configuration preflight (issue #558).
 *
 * Usage:
 *   node scripts/preflight.mjs \
 *     --env-file backend/.env.contracts \
 *     --deployments deployments/testnet.json \
 *     [--require-network testnet] \
 *     [--profile testnet|local]
 *
 * Validates contract IDs (format + distinctness), that the default asset has a
 * configured SAC contract, that the deployment record and asset metadata match
 * the environment, and that the configured network matches. Never prints secret
 * values. Exit code 0 means valid; 1 means at least one problem.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  ASSET_ENV_KEYS,
  CANONICAL_TESTNET,
  DEPLOYMENT_ASSET_FIELDS,
} from "./lib/canonical-assets.mjs";

const args = process.argv.slice(2);
function arg(name, fallback = "") {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] ? args[index + 1] : fallback;
}

const envFile = arg("--env-file");
const deploymentsFile = arg("--deployments");
const requireNetwork = arg("--require-network");
const profile = arg("--profile");

function parseEnvFile(file) {
  const env = {};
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

const errors = [];
const env = envFile ? parseEnvFile(envFile) : process.env;
const isContractId = (value) => /^C[A-Z2-7]{55}$/.test(value);
const isAccountId = (value) => /^G[A-Z2-7]{55}$/.test(value);

const contractFields = [
  ["ESCROW_CONTRACT_ID", true],
  ["DISPUTE_CONTRACT_ID", true],
  ["REPUTATION_CONTRACT_ID", true],
  ["USDC_CONTRACT_ID", false],
  ["XLM_CONTRACT_ID", false],
];

const seen = new Map();
for (const [field, required] of contractFields) {
  const value = (env[field] ?? "").trim();
  if (!value) {
    if (required) errors.push(`${field}: required but empty`);
    continue;
  }
  if (!isContractId(value)) errors.push(`${field}: not a valid contract strkey (C...)`);
  if (seen.has(value)) {
    errors.push(`${field}: duplicates ${seen.get(value)} (${value})`);
  } else {
    seen.set(value, field);
  }
}
const defaultAsset = (env.DEFAULT_ASSET ?? "USDC").trim().toUpperCase() || "USDC";
if (!["USDC", "XLM"].includes(defaultAsset)) {
  errors.push(`DEFAULT_ASSET: must be USDC or XLM (got ${env.DEFAULT_ASSET})`);
} else {
  const defaultField = ASSET_ENV_KEYS[defaultAsset];
  if (!(env[defaultField] ?? "").trim()) {
    errors.push(
      `${defaultField}: required because DEFAULT_ASSET=${defaultAsset}; configure the ${defaultAsset} SAC contract or set DEFAULT_ASSET to a configured asset`,
    );
  }
}

if (profile && !["testnet", "local"].includes(profile)) {
  errors.push(`--profile: unknown profile ${profile} (expected testnet or local)`);
}

if (profile === "testnet") {
  if ((env.STELLAR_NETWORK ?? "").trim() !== "testnet") {
    errors.push(`STELLAR_NETWORK: testnet profile requires STELLAR_NETWORK=testnet`);
  }
  if (defaultAsset !== CANONICAL_TESTNET.defaultAsset) {
    errors.push(
      `DEFAULT_ASSET: testnet profile expects ${CANONICAL_TESTNET.defaultAsset} (got ${defaultAsset})`,
    );
  }
  for (const [symbol, asset] of Object.entries(CANONICAL_TESTNET.assets)) {
    const field = ASSET_ENV_KEYS[symbol];
    const configured = (env[field] ?? "").trim();
    if (configured && configured !== asset.contractId) {
      errors.push(
        `${field}: testnet profile expects canonical ${symbol} SAC ${asset.contractId}, got ${configured}`,
      );
    }
  }
}

for (const field of ["ARBITRATOR_ADDRESSES", "INDEXER_ADMIN_ADDRESSES"]) {
  for (const address of (env[field] ?? "").split(",").map((v) => v.trim()).filter(Boolean)) {
    if (!isAccountId(address)) errors.push(`${field}: invalid Stellar account address ${address}`);
  }
}

if (requireNetwork && env.STELLAR_NETWORK && env.STELLAR_NETWORK !== requireNetwork) {
  errors.push(`STELLAR_NETWORK: expected ${requireNetwork}, got ${env.STELLAR_NETWORK}`);
}

if (deploymentsFile && existsSync(deploymentsFile)) {
  let record;
  try {
    record = JSON.parse(readFileSync(deploymentsFile, "utf8"));
  } catch (err) {
    errors.push(`${deploymentsFile}: invalid JSON (${err.message})`);
  }
  if (record) {
    for (const [envKey, recordKey] of [
      ["ESCROW_CONTRACT_ID", "escrow_contract_id"],
      ["DISPUTE_CONTRACT_ID", "dispute_contract_id"],
      ["REPUTATION_CONTRACT_ID", "reputation_contract_id"],
      ...Object.entries(ASSET_ENV_KEYS).map(([symbol, envKey]) => [
        envKey,
        DEPLOYMENT_ASSET_FIELDS[symbol],
      ]),
    ]) {
      const deployed = String(record[recordKey] ?? "");
      const configured = (env[envKey] ?? "").trim();
      if (deployed && configured && configured !== deployed) {
        errors.push(`${envKey}: ${configured} does not match deployment record ${deployed}`);
      }
      if (deployed && !configured) errors.push(`${envKey}: missing but deployment record has ${deployed}`);
    }
    if (requireNetwork && record.network && record.network !== requireNetwork) {
      errors.push(`${deploymentsFile}: network ${record.network} does not match ${requireNetwork}`);
    }
    if (record.default_asset && record.default_asset !== defaultAsset) {
      errors.push(
        `DEFAULT_ASSET: ${defaultAsset} does not match deployment record default_asset ${record.default_asset}`,
      );
    }
    if (record.assets && typeof record.assets === "object") {
      for (const symbol of Object.keys(ASSET_ENV_KEYS)) {
        const configured = (env[ASSET_ENV_KEYS[symbol]] ?? "").trim();
        const meta = record.assets[symbol];
        if (!configured) continue;
        if (!meta) {
          errors.push(`${ASSET_ENV_KEYS[symbol]}: deployment record has no assets.${symbol} metadata`);
          continue;
        }
        if (meta.contract_id && configured !== String(meta.contract_id)) {
          errors.push(`${ASSET_ENV_KEYS[symbol]}: ${configured} does not match assets.${symbol}.contract_id ${meta.contract_id}`);
        }
        if (!meta.symbol || typeof meta.symbol !== "string") {
          errors.push(`${ASSET_ENV_KEYS[symbol]}: deployment record assets.${symbol}.symbol is missing`);
        }
        if (!Number.isInteger(meta.decimals) || meta.decimals < 0) {
          errors.push(`${ASSET_ENV_KEYS[symbol]}: deployment record assets.${symbol}.decimals must be a non-negative integer`);
        }
      }
    }
    if (profile === "testnet") {
      if (record.assets) {
        for (const [symbol, canonical] of Object.entries(CANONICAL_TESTNET.assets)) {
          const meta = record.assets[symbol];
          if (!meta) {
            errors.push(`${deploymentsFile}: missing canonical assets.${symbol} metadata`);
            continue;
          }
          if (meta.contract_id !== canonical.contractId) {
            errors.push(
              `${deploymentsFile}: assets.${symbol}.contract_id is ${meta.contract_id}, expected canonical ${canonical.contractId}`,
            );
          }
          if (Number(meta.decimals) !== canonical.decimals) {
            errors.push(
              `${deploymentsFile}: assets.${symbol}.decimals is ${meta.decimals}, expected ${canonical.decimals}`,
            );
          }
        }
      } else if (profile === "testnet") {
        errors.push(`${deploymentsFile}: testnet profile requires assets metadata (symbol/decimals/contract_id)`);
      }
    }
  }
} else if (deploymentsFile) {
  errors.push(`${deploymentsFile}: deployment record not found`);
}

if (errors.length > 0) {
  console.error(`Preflight failed (${errors.length} problem${errors.length === 1 ? "" : "s"}):`);
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}

console.log("Preflight passed: configuration and deployment record are consistent.");

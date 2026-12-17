/**
 * contractFreshness.ts
 *
 * Detects contract ids that the backend is configured with but that no longer
 * match the most recent deploy.
 *
 * The escrow/dispute/reputation ids change on every `scripts/deploy_testnet.sh`
 * run, and they are consumed from more than one place: the frontend build, the
 * backend's environment, and `render.yaml`. A redeploy that updates only the
 * frontend leaves the indexer filtering Soroban RPC for the *superseded*
 * contracts, so it silently applies nothing while `/health` and every other
 * signal stay green (issue #91).
 *
 * `deployments/testnet.json` is the single source of truth for the live ids.
 * These helpers compare the backend's configuration against it and describe the
 * divergence, so `startIndexer()` can log a loud warning instead of mirroring
 * the wrong chain.
 *
 * The comparison is deliberately pure so it can be unit-tested without a chain,
 * a database, or a real deployment record.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  Account,
  BASE_FEE,
  Contract,
  Networks,
  scValToNative,
  SorobanRpc,
  TransactionBuilder,
} from "@stellar/stellar-sdk";

/** The three contracts the event indexer follows. */
export type ContractIdName = "escrow" | "dispute" | "reputation";

/** The contract ids the backend is running with (from its environment). */
export interface ConfiguredContractIds {
  escrow: string;
  dispute: string;
  reputation: string;
}

/** The subset of `deployments/testnet.json` this check reads. */
export interface DeploymentRecord {
  schema_version?: number;
  network?: string;
  network_passphrase?: string;
  rpc_url?: string;
  horizon_url?: string;
  admin?: string;
  escrow_contract_id?: string;
  dispute_contract_id?: string;
  reputation_contract_id?: string;
  usdc_contract_id?: string;
  xlm_contract_id?: string;
  default_asset?: string;
  assets?: Record<
    string,
    {
      contract_id?: string;
      symbol?: string;
      decimals?: number;
      issuer?: string;
      asset_code?: string;
      kind?: string;
    }
  >;
  config?: {
    escrow?: {
      admin?: string;
      dispute_contract?: string;
      dispute_timeout_seconds?: number;
      dispute_bond?: string | number;
      max_active_disputes?: number;
      paused?: boolean;
    };
    dispute?: {
      admin?: string;
      arbitrators?: string[];
      threshold?: number;
      panel_version?: number;
      paused?: boolean;
    };
    reputation?: {
      admin?: string;
      escrow_contract?: string;
    };
    default_asset?: string;
  };
  deployment?: Record<string, unknown>;
}

export interface ContractIdMismatch {
  name: ContractIdName;
  /** The superseded id the backend is configured with. */
  configured: string;
  /** The id recorded by the most recent deploy. */
  deployed: string;
}

export type ContractIdFreshness =
  /** Every deployed id is configured and matches. */
  | { status: "fresh" }
  /** No ids are configured at all — the indexer is already disabled and warns. */
  | { status: "unconfigured" }
  /** The deploy record is missing or unreadable, so nothing could be compared. */
  | { status: "unverifiable"; reason: string }
  /** At least one configured id points at a superseded contract. */
  | { status: "stale"; mismatches: ContractIdMismatch[]; missing: ContractIdName[] };

/** The deploy-record field holding each contract's id. */
const RECORD_FIELDS: Record<ContractIdName, keyof DeploymentRecord> = {
  escrow: "escrow_contract_id",
  dispute: "dispute_contract_id",
  reputation: "reputation_contract_id",
};

const CONTRACT_NAMES: ContractIdName[] = ["escrow", "dispute", "reputation"];

/**
 * Compare the configured ids against a parsed deploy record.
 *
 * A record field that is empty means "nothing deployed for this contract yet",
 * so it is skipped rather than treated as a mismatch. A configured id that is
 * empty while the record has one is reported as `missing`: the indexer will not
 * follow that contract at all.
 */
export function compareContractIds(
  configured: ConfiguredContractIds,
  record: DeploymentRecord | null | undefined,
): ContractIdFreshness {
  if (CONTRACT_NAMES.every((name) => configured[name].length === 0)) {
    return { status: "unconfigured" };
  }

  if (!record) {
    return { status: "unverifiable", reason: "no deployment record" };
  }

  const mismatches: ContractIdMismatch[] = [];
  const missing: ContractIdName[] = [];

  for (const name of CONTRACT_NAMES) {
    const configuredId = configured[name];
    const deployedId = String(record[RECORD_FIELDS[name]] ?? "");

    // Nothing deployed for this contract — nothing to compare against.
    if (deployedId.length === 0) continue;

    if (configuredId.length === 0) {
      missing.push(name);
    } else if (configuredId !== deployedId) {
      mismatches.push({ name, configured: configuredId, deployed: deployedId });
    }
  }

  if (mismatches.length === 0 && missing.length === 0) return { status: "fresh" };
  return { status: "stale", mismatches, missing };
}

/**
 * A loud, actionable warning for a stale result, or `null` when there is
 * nothing to say. The `[config]` prefix is intentionally distinctive so it can
 * be grepped out of production logs (see docs/DEPLOYMENT.md).
 */
export function describeFreshness(freshness: ContractIdFreshness): string | null {
  if (freshness.status !== "stale") return null;

  const details = [
    ...freshness.mismatches.map(
      (mismatch) =>
        `  - ${mismatch.name}: configured ${mismatch.configured}, deployed ${mismatch.deployed}`,
    ),
    ...freshness.missing.map(
      (name) =>
        `  - ${name}: not configured — its events will not be indexed at all`,
    ),
  ];

  return (
    "[config] Contract IDs do not match the latest deploy — the indexer is " +
    "probably following superseded contracts and will silently miss events. " +
    "Re-run scripts/deploy_testnet.sh and update ESCROW_CONTRACT_ID, " +
    "DISPUTE_CONTRACT_ID and REPUTATION_CONTRACT_ID, then restart the backend.\n" +
    details.join("\n")
  );
}

/**
 * Where the committed deploy record lives. Tried in order, first hit wins:
 *
 *   1. `DEPLOYMENTS_FILE` (explicit override, relative to `cwd`)
 *   2. `<cwd>/deployments/testnet.json` — run from the repo root
 *   3. `<cwd>/../deployments/testnet.json` — run from `backend/`
 *   4. `../../../deployments/testnet.json` from this module — tsx, repo root
 *   5. `../../deployments/testnet.json` from this module — built, `/app/deployments`
 */
export function resolveDeploymentsFile(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string | null {
  // An explicit DEPLOYMENTS_FILE is authoritative: if it is set but missing we
  // report "no record" instead of silently comparing against some other file.
  const override = env.DEPLOYMENTS_FILE;
  if (override) {
    const resolved = path.resolve(cwd, override);
    return existsSync(resolved) ? resolved : null;
  }

  const candidates = [
    path.resolve(cwd, "deployments/testnet.json"),
    path.resolve(cwd, "../deployments/testnet.json"),
    path.resolve(__dirname, "../../../deployments/testnet.json"),
    path.resolve(__dirname, "../../deployments/testnet.json"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

/** Parse a deploy record, or return `null` when the file is missing/invalid. */
export function loadDeploymentRecord(file: string): DeploymentRecord | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as DeploymentRecord;
  } catch {
    return null;
  }
}

/**
 * Read the deploy record, compare it with the configured ids and log the
 * warning when they diverge. Injected `env`/`cwd`/`log` keep it testable.
 */
export function checkConfiguredContractIds(
  configured: ConfiguredContractIds,
  log: (message: string) => void = console.warn,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): ContractIdFreshness {
  const file = resolveDeploymentsFile(env, cwd);
  const record = file ? loadDeploymentRecord(file) : null;
  const freshness = compareContractIds(configured, record);

  const warning = describeFreshness(freshness);
  if (warning) log(warning);

  return freshness;
}

// ---------------------------------------------------------------------------
// On-chain contract configuration sync verification (Issue #316)
// ---------------------------------------------------------------------------

const SIMULATION_ONLY_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

export interface OnChainAssetMetadata {
  symbol?: string;
  decimals?: number;
}

export interface OnChainContractSettings {
  escrowDisputeContract?: string;
  escrowDisputeTimeoutSeconds?: number | bigint;
  escrowAdmin?: string;
  escrowDisputeBond?: number | bigint | string;
  escrowMaxActiveDisputes?: number;
  escrowPaused?: boolean;
  disputeArbitrators?: string[];
  disputeThreshold?: number;
  disputeAdmin?: string;
  disputePanelVersion?: number;
  disputePaused?: boolean;
  reputationAdmin?: string;
  reputationEscrowContract?: string;
  assetMetadata?: Record<string, OnChainAssetMetadata>;
}

export interface ExpectedAssetMetadata {
  /** Registry symbol used to key the manifest and backend config. */
  symbol: string;
  contractId: string;
  /** Expected on-chain token symbol; defaults to `symbol` (XLM accepts native). */
  expectedSymbol?: string;
  decimals: number;
}

export interface ExpectedContractSettings {
  escrowContractId?: string;
  disputeContractId?: string;
  reputationContractId?: string;
  reputationEscrowContractId?: string;
  arbitratorAddresses?: string[];
  disputeTimeoutSeconds?: number | bigint;
  disputeThreshold?: number;
  escrowAdmin?: string;
  disputeAdmin?: string;
  reputationAdmin?: string;
  disputeBond?: number | bigint | string;
  maxActiveDisputes?: number;
  escrowPaused?: boolean;
  disputePaused?: boolean;
  disputePanelVersion?: number;
  assets?: ExpectedAssetMetadata[];
}

export interface ExpectedSettingsConfig {
  ESCROW_CONTRACT_ID: string;
  DISPUTE_CONTRACT_ID: string;
  REPUTATION_CONTRACT_ID: string;
  USDC_CONTRACT_ID: string;
  XLM_CONTRACT_ID: string;
  ARBITRATOR_ADDRESSES: string;
  DEFAULT_ASSET?: string;
}

/**
 * Build the expected on-chain settings from backend env plus the committed
 * deployment manifest. Manifest-only values are included when present so
 * startup/preflight verification checks the full configured surface.
 */
export function expectedContractSettingsFromConfig(
  config: ExpectedSettingsConfig,
  record?: DeploymentRecord | null,
): ExpectedContractSettings {
  const assets: ExpectedAssetMetadata[] = [];
  if (config.USDC_CONTRACT_ID) {
    assets.push({
      symbol: "USDC",
      contractId: config.USDC_CONTRACT_ID,
      expectedSymbol: record?.assets?.USDC?.symbol ?? "USDC",
      decimals:
        typeof record?.assets?.USDC?.decimals === "number"
          ? record.assets.USDC.decimals
          : 7,
    });
  }
  if (config.XLM_CONTRACT_ID) {
    assets.push({
      symbol: "XLM",
      contractId: config.XLM_CONTRACT_ID,
      expectedSymbol: record?.assets?.XLM?.symbol ?? "native",
      decimals:
        typeof record?.assets?.XLM?.decimals === "number"
          ? record.assets.XLM.decimals
          : 7,
    });
  }
  const envArbitrators = config.ARBITRATOR_ADDRESSES.split(",")
    .map((a) => a.trim())
    .filter(Boolean);
  const recordArbitrators = record?.config?.dispute?.arbitrators;

  return {
    escrowContractId: config.ESCROW_CONTRACT_ID,
    disputeContractId: config.DISPUTE_CONTRACT_ID,
    reputationContractId: config.REPUTATION_CONTRACT_ID,
    reputationEscrowContractId:
      config.ESCROW_CONTRACT_ID || record?.config?.reputation?.escrow_contract,
    arbitratorAddresses:
      envArbitrators.length > 0
        ? envArbitrators
        : Array.isArray(recordArbitrators)
          ? recordArbitrators
          : undefined,
    disputeTimeoutSeconds: record?.config?.escrow?.dispute_timeout_seconds,
    disputeThreshold: record?.config?.dispute?.threshold,
    escrowAdmin: record?.config?.escrow?.admin ?? record?.admin,
    disputeAdmin: record?.config?.dispute?.admin ?? record?.admin,
    reputationAdmin: record?.config?.reputation?.admin ?? record?.admin,
    disputeBond: record?.config?.escrow?.dispute_bond,
    maxActiveDisputes: record?.config?.escrow?.max_active_disputes,
    escrowPaused: record?.config?.escrow?.paused,
    disputePaused: record?.config?.dispute?.paused,
    disputePanelVersion: record?.config?.dispute?.panel_version,
    assets,
  };
}

export interface ConfigDriftMismatch {
  field: string;
  expected: string;
  actual: string;
}

export type ContractConfigSyncStatus =
  | { status: "synced" }
  | { status: "unconfigured" }
  | { status: "unverifiable"; reason: string }
  | { status: "drifted"; mismatches: ConfigDriftMismatch[] };

/**
 * Pure comparison between expected backend contract environment settings and
 * settings retrieved from live on-chain contract state.
 */
export function compareContractConfigurationSync(
  expected: ExpectedContractSettings,
  onChain: OnChainContractSettings,
): ContractConfigSyncStatus {
  if (
    !expected.escrowContractId &&
    !expected.disputeContractId &&
    !expected.reputationContractId &&
    !(expected.assets && expected.assets.length > 0)
  ) {
    return { status: "unconfigured" };
  }

  const mismatches: ConfigDriftMismatch[] = [];
  const check = (field: string, expectedValue: string | undefined, actualValue: string | undefined) => {
    if (expectedValue === undefined || actualValue === undefined) return;
    if (expectedValue !== actualValue) {
      mismatches.push({ field, expected: expectedValue, actual: actualValue });
    }
  };

  // 1. Escrow's dispute_contract pointer
  if (
    expected.disputeContractId &&
    onChain.escrowDisputeContract !== undefined &&
    onChain.escrowDisputeContract !== expected.disputeContractId
  ) {
    mismatches.push({
      field: "escrow_dispute_contract",
      expected: expected.disputeContractId,
      actual: onChain.escrowDisputeContract,
    });
  }

  // 2. Escrow dispute timeout seconds
  if (
    expected.disputeTimeoutSeconds !== undefined &&
    onChain.escrowDisputeTimeoutSeconds !== undefined &&
    BigInt(onChain.escrowDisputeTimeoutSeconds) !== BigInt(expected.disputeTimeoutSeconds)
  ) {
    mismatches.push({
      field: "dispute_timeout_seconds",
      expected: String(expected.disputeTimeoutSeconds),
      actual: String(onChain.escrowDisputeTimeoutSeconds),
    });
  }

  // 3. Dispute arbitrators panel
  if (
    expected.arbitratorAddresses &&
    expected.arbitratorAddresses.length > 0 &&
    onChain.disputeArbitrators !== undefined
  ) {
    const expectedSorted = [...new Set(expected.arbitratorAddresses.map((a) => a.trim()))].sort();
    const onChainSorted = [...new Set(onChain.disputeArbitrators.map((a) => a.trim()))].sort();
    if (
      expectedSorted.length !== onChainSorted.length ||
      expectedSorted.some((addr, i) => addr !== onChainSorted[i])
    ) {
      mismatches.push({
        field: "dispute_arbitrators",
        expected: expectedSorted.join(", "),
        actual: onChainSorted.join(", "),
      });
    }
  }

  // 4. Dispute threshold
  if (
    expected.disputeThreshold !== undefined &&
    onChain.disputeThreshold !== undefined &&
    onChain.disputeThreshold !== expected.disputeThreshold
  ) {
    mismatches.push({
      field: "dispute_threshold",
      expected: String(expected.disputeThreshold),
      actual: String(onChain.disputeThreshold),
    });
  }

  // 5. Remaining admin/configuration state and token metadata (issue #549).
  check("escrow_admin", expected.escrowAdmin, onChain.escrowAdmin);
  check("dispute_admin", expected.disputeAdmin, onChain.disputeAdmin);
  check("reputation_admin", expected.reputationAdmin, onChain.reputationAdmin);
  check(
    "reputation_escrow_contract",
    expected.reputationEscrowContractId,
    onChain.reputationEscrowContract,
  );

  if (expected.disputeBond !== undefined && onChain.escrowDisputeBond !== undefined) {
    check(
      "escrow_dispute_bond",
      String(BigInt(expected.disputeBond)),
      String(BigInt(onChain.escrowDisputeBond)),
    );
  }
  if (
    expected.maxActiveDisputes !== undefined &&
    onChain.escrowMaxActiveDisputes !== undefined
  ) {
    check(
      "escrow_max_active_disputes",
      String(expected.maxActiveDisputes),
      String(onChain.escrowMaxActiveDisputes),
    );
  }
  if (expected.escrowPaused !== undefined && onChain.escrowPaused !== undefined) {
    check("escrow_paused", String(expected.escrowPaused), String(onChain.escrowPaused));
  }
  if (expected.disputePaused !== undefined && onChain.disputePaused !== undefined) {
    check("dispute_paused", String(expected.disputePaused), String(onChain.disputePaused));
  }
  if (
    expected.disputePanelVersion !== undefined &&
    onChain.disputePanelVersion !== undefined
  ) {
    check(
      "dispute_panel_version",
      String(expected.disputePanelVersion),
      String(onChain.disputePanelVersion),
    );
  }

  for (const asset of expected.assets ?? []) {
    const actual = onChain.assetMetadata?.[asset.symbol];
    if (!actual) continue;
    if (actual.symbol !== undefined) {
      const expectedSymbol = asset.expectedSymbol ?? asset.symbol;
      const accepted =
        actual.symbol === expectedSymbol ||
        (asset.symbol === "XLM" && (actual.symbol === "native" || actual.symbol === "XLM"));
      if (!accepted) {
        mismatches.push({
          field: `asset_${asset.symbol}_symbol`,
          expected: expectedSymbol,
          actual: actual.symbol,
        });
      }
    }
    if (actual.decimals !== undefined && actual.decimals !== asset.decimals) {
      mismatches.push({
        field: `asset_${asset.symbol}_decimals`,
        expected: String(asset.decimals),
        actual: String(actual.decimals),
      });
    }
  }

  if (mismatches.length === 0) {
    return { status: "synced" };
  }

  return { status: "drifted", mismatches };
}

/**
 * Actionable critical error message when contract configuration drift is detected.
 */
export function describeContractDrift(result: ContractConfigSyncStatus): string | null {
  if (result.status !== "drifted") return null;

  const details = result.mismatches.map(
    (m) => `  - ${m.field}: expected "${m.expected}", but on-chain state is "${m.actual}"`,
  );

  return (
    "[config] Critical contract configuration drift detected between on-chain state and backend settings!\n" +
    details.join("\n") +
    "\nTransactions relying on these contracts will fail simulation or be rejected by access controls."
  );
}

export interface VerifyContractSyncOptions {
  escrowContractId?: string;
  disputeContractId?: string;
  reputationContractId?: string;
  reputationEscrowContractId?: string;
  arbitratorAddresses?: string | string[];
  disputeTimeoutSeconds?: number | bigint;
  disputeThreshold?: number;
  escrowAdmin?: string;
  disputeAdmin?: string;
  reputationAdmin?: string;
  disputeBond?: number | bigint | string;
  maxActiveDisputes?: number;
  escrowPaused?: boolean;
  disputePaused?: boolean;
  disputePanelVersion?: number;
  assets?: ExpectedAssetMetadata[];
  sorobanServer?: SorobanRpc.Server;
  log?: (message: string) => void;
  readView?: (contractId: string, method: string) => Promise<unknown>;
}

/**
 * Verify on-chain contract settings match backend environment configurations.
 * Invokes view methods on Escrow (dispute_contract, dispute_timeout_seconds)
 * and Dispute (arbitrators, threshold).
 */
export async function verifyContractConfigurationSync(
  options: VerifyContractSyncOptions = {},
): Promise<ContractConfigSyncStatus> {
  const escrowContractId = options.escrowContractId ?? process.env.ESCROW_CONTRACT_ID ?? "";
  const disputeContractId = options.disputeContractId ?? process.env.DISPUTE_CONTRACT_ID ?? "";
  const reputationContractId =
    options.reputationContractId ?? process.env.REPUTATION_CONTRACT_ID ?? "";
  const arbitratorAddresses =
    Array.isArray(options.arbitratorAddresses)
      ? options.arbitratorAddresses
      : (options.arbitratorAddresses ?? process.env.ARBITRATOR_ADDRESSES ?? "")
          .split(",")
          .map((a) => a.trim())
          .filter(Boolean);
  const log = options.log ?? console.warn;

  if (
    !escrowContractId &&
    !disputeContractId &&
    !reputationContractId &&
    !(options.assets && options.assets.length > 0)
  ) {
    return { status: "unconfigured" };
  }

  const reader =
    options.readView ??
    (async (contractId: string, method: string): Promise<unknown> => {
      const rpcUrl = process.env.SOROBAN_RPC_URL;
      if (!rpcUrl) throw new Error("SOROBAN_RPC_URL is not configured");
      const server = options.sorobanServer ?? new SorobanRpc.Server(rpcUrl);
      const network =
        process.env.STELLAR_NETWORK === "mainnet" ? Networks.PUBLIC : Networks.TESTNET;
      const account = new Account(SIMULATION_ONLY_SOURCE, "0");
      const contract = new Contract(contractId);
      const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: network })
        .addOperation(contract.call(method))
        .setTimeout(30)
        .build();

      const sim = await server.simulateTransaction(tx);
      if (SorobanRpc.Api.isSimulationSuccess(sim) && sim.result) {
        return scValToNative(sim.result.retval);
      }
      throw new Error(
        `Simulation failed for ${method}: ${SorobanRpc.Api.isSimulationError(sim) ? sim.error : "unknown error"}`,
      );
    });

  const onChain: OnChainContractSettings = {};
  const readOptional = async (contractId: string, method: string): Promise<unknown> => {
    try {
      return await reader(contractId, method);
    } catch {
      return undefined;
    }
  };

  try {
    if (escrowContractId) {
      const disputeContract = await reader(escrowContractId, "dispute_contract");
      if (disputeContract !== undefined) {
        onChain.escrowDisputeContract = String(disputeContract);
      }
      const timeout = await readOptional(escrowContractId, "dispute_timeout_seconds");
      if (timeout !== undefined) {
        onChain.escrowDisputeTimeoutSeconds =
          typeof timeout === "bigint" ? timeout : Number(timeout);
      }
      const bond = await readOptional(escrowContractId, "dispute_bond");
      if (bond !== undefined) onChain.escrowDisputeBond = String(bond);
      const maxActive = await readOptional(escrowContractId, "max_active_disputes");
      if (maxActive !== undefined) onChain.escrowMaxActiveDisputes = Number(maxActive);
      const escrowPaused = await readOptional(escrowContractId, "is_paused");
      if (escrowPaused !== undefined) onChain.escrowPaused = Boolean(escrowPaused);
      const escrowAdmin = await readOptional(escrowContractId, "get_admin");
      if (escrowAdmin !== undefined) onChain.escrowAdmin = String(escrowAdmin);
    }

    if (disputeContractId) {
      const arbitrators = await reader(disputeContractId, "arbitrators");
      if (Array.isArray(arbitrators)) {
        onChain.disputeArbitrators = arbitrators.map((a) => String(a));
      }
      const threshold = await readOptional(disputeContractId, "threshold");
      if (threshold !== undefined) onChain.disputeThreshold = Number(threshold);
      const panelVersion = await readOptional(disputeContractId, "panel_version");
      if (panelVersion !== undefined) onChain.disputePanelVersion = Number(panelVersion);
      const disputePaused = await readOptional(disputeContractId, "is_paused");
      if (disputePaused !== undefined) onChain.disputePaused = Boolean(disputePaused);
      const disputeAdmin = await readOptional(disputeContractId, "get_admin");
      if (disputeAdmin !== undefined) onChain.disputeAdmin = String(disputeAdmin);
    }

    if (reputationContractId) {
      const reputationAdmin = await readOptional(reputationContractId, "get_admin");
      if (reputationAdmin !== undefined) onChain.reputationAdmin = String(reputationAdmin);
      const reputationEscrow = await readOptional(reputationContractId, "escrow_contract");
      if (reputationEscrow !== undefined) {
        onChain.reputationEscrowContract = String(reputationEscrow);
      }
    }

    if (options.assets && options.assets.length > 0) {
      onChain.assetMetadata = {};
      for (const asset of options.assets) {
        if (!asset.contractId) continue;
        const symbol = await reader(asset.contractId, "symbol");
        const decimals = await reader(asset.contractId, "decimals");
        onChain.assetMetadata[asset.symbol] = {
          symbol: symbol !== undefined ? String(symbol) : undefined,
          decimals: decimals !== undefined ? Number(decimals) : undefined,
        };
      }
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    log(`[config] Could not verify on-chain contract sync: ${reason}`);
    return { status: "unverifiable", reason };
  }

  const syncResult = compareContractConfigurationSync(
    {
      escrowContractId,
      disputeContractId,
      reputationContractId,
      reputationEscrowContractId: options.reputationEscrowContractId ?? escrowContractId,
      arbitratorAddresses,
      disputeTimeoutSeconds: options.disputeTimeoutSeconds,
      disputeThreshold: options.disputeThreshold,
      escrowAdmin: options.escrowAdmin,
      disputeAdmin: options.disputeAdmin,
      reputationAdmin: options.reputationAdmin,
      disputeBond: options.disputeBond,
      maxActiveDisputes: options.maxActiveDisputes,
      escrowPaused: options.escrowPaused,
      disputePaused: options.disputePaused,
      disputePanelVersion: options.disputePanelVersion,
      assets: options.assets,
    },
    onChain,
  );

  const driftWarning = describeContractDrift(syncResult);
  if (driftWarning) {
    log(driftWarning);
  }

  return syncResult;
}


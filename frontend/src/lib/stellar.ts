/**
 * stellar.ts
 *
 * Thin wrapper around @stellar/stellar-sdk for use throughout the app.
 * All contract addresses and network config live here so contributors
 * only need to change one file when deploying to a new network.
 *
 * The Soroban transaction pipeline is:
 *   build → simulateTransaction → assembleTransaction → sign (Freighter)
 *   → sendTransaction → poll getTransaction
 *
 * Contributor Notes:
 * - VITE_ env vars are injected at build time via Vite.
 * - For testnet development copy .env.example → .env and fill in deployed
 *   addresses (scripts/deploy_testnet.sh writes this file for you).
 * - Never commit real secret keys; Freighter handles signing in the browser.
 * - Reads must work with no wallet: `readContract` simulates from the read-only
 *   source below and never touches the visitor's account (see READONLY_SOURCE).
 */

import {
  Account,
  BASE_FEE,
  Contract,
  Networks,
  SorobanRpc,
  TransactionBuilder,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { fromBaseUnits, toBaseUnits, type AssetCode } from "./assets";
import {
  ContractReadError,
  SubmissionError,
  asReadError,
  classifyReadFailure,
  friendlyError,
  type ContractErrorContract,
} from "./errors";

// ---------------------------------------------------------------------------
// Network config
// ---------------------------------------------------------------------------

export type NetworkName = "testnet" | "mainnet";

const NETWORK_CONFIG = {
  testnet: {
    networkPassphrase: Networks.TESTNET,
    rpcUrl: "https://soroban-testnet.stellar.org",
    horizonUrl: "https://horizon-testnet.stellar.org",
  },
  mainnet: {
    networkPassphrase: Networks.PUBLIC,
    rpcUrl: "https://soroban-mainnet.stellar.org",
    horizonUrl: "https://horizon.stellar.org",
  },
} as const;

export const ACTIVE_NETWORK: NetworkName =
  (import.meta.env.VITE_NETWORK as NetworkName) ?? "testnet";

export const { networkPassphrase, rpcUrl, horizonUrl } =
  NETWORK_CONFIG[ACTIVE_NETWORK];

/** stellar.expert uses `public` (not `mainnet`) in its explorer paths. */
const EXPLORER_HOST: Record<NetworkName, string> = {
  testnet: "https://stellar.expert/explorer/testnet",
  mainnet: "https://stellar.expert/explorer/public",
};

/** Link to a transaction on stellar.expert for the active network. */
export const explorerTxUrl = (hash: string): string =>
  `${EXPLORER_HOST[ACTIVE_NETWORK]}/tx/${hash}`;

/** Link to a contract on stellar.expert for the active network. */
export const explorerContractUrl = (contractId: string): string =>
  `${EXPLORER_HOST[ACTIVE_NETWORK]}/contract/${contractId}`;

// ---------------------------------------------------------------------------
// Deployed contract addresses (set via .env)
// ---------------------------------------------------------------------------

export const CONTRACT_ADDRESSES = {
  escrow: import.meta.env.VITE_ESCROW_CONTRACT_ID ?? "",
  dispute: import.meta.env.VITE_DISPUTE_CONTRACT_ID ?? "",
  reputation: import.meta.env.VITE_REPUTATION_CONTRACT_ID ?? "",
  /** USDC issued by Circle on Stellar */
  usdc: import.meta.env.VITE_USDC_CONTRACT_ID ?? "",
} as const;

export const server = new SorobanRpc.Server(rpcUrl, { allowHttp: false });

// ---------------------------------------------------------------------------
// Read-only simulation source
// ---------------------------------------------------------------------------

/**
 * All-zero ed25519 public key. It has no secret key and no ledger entry, and it
 * is only ever used as a simulation source, so it cannot move funds.
 */
const SIMULATION_ONLY_SOURCE =
  "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

/**
 * Public key used as the source account for read-only simulations.
 *
 * A Soroban view is executed as a *simulated* transaction, and the SDK needs an
 * `Account` (public key + sequence number) to build one. The source never signs
 * and is never charged, so for simulation it does not need to exist on-chain —
 * the RPC runs the contract call and returns its result. Using an all-zero,
 * secret-less key therefore lets a shared `/jobs/:id` or `/profile/:address`
 * link render in a fresh browser with no wallet, no extension and no funded
 * account; the sequence number is irrelevant to simulation and is never
 * submitted anywhere.
 *
 * Set `VITE_READONLY_SOURCE` to a funded public key if the RPC provider you use
 * rejects simulations whose source account is absent from the ledger. It is then
 * loaded with `getAccount` so the simulation uses its real sequence number.
 * Either way the account is only read from, never signed with.
 */
export const READONLY_SOURCE: string =
  import.meta.env.VITE_READONLY_SOURCE || SIMULATION_ONLY_SOURCE;

// ---------------------------------------------------------------------------
// ScVal helpers (re-exported from @stellar-freelance/sdk)
// ---------------------------------------------------------------------------

export {
  scAddress,
  scU64,
  scU32,
  scI128,
  scString,
  milestonesToScVal,
} from "./sdk/scval";
export type { MilestoneArg as MilestoneInput } from "./sdk/types";

// ---------------------------------------------------------------------------
// Base-unit conversion
//
// On-chain amounts are integer base units whose scale is defined by the asset's
// canonical metadata (see `lib/assets.ts`). Conversion is strict: decimal
// strings are parsed exactly, extra fractional digits are rejected rather than
// truncated, and JS `Number` float arithmetic is never used for ScVal values.
// ---------------------------------------------------------------------------

/** Default asset used by the stroop-named helpers below. */
const DEFAULT_STROOP_ASSET: AssetCode = "USDC";

/**
 * Convert a decimal amount (string or bigint base units) to integer base units
 * for `asset`. Throws a descriptive error on invalid input instead of silently
 * truncating or rounding.
 */
export const toStroops = (
  units: string | bigint,
  asset: AssetCode = DEFAULT_STROOP_ASSET,
): bigint => toBaseUnits(units, asset);

/**
 * Convert integer base units back to a canonical decimal string for `asset`.
 */
export const fromStroops = (
  baseUnits: bigint,
  asset: AssetCode = DEFAULT_STROOP_ASSET,
): string => fromBaseUnits(baseUnits, asset);

// ---------------------------------------------------------------------------
// Transaction pipeline
// ---------------------------------------------------------------------------

export interface BuiltTransaction {
  /** Assembled (footprint + resource fees applied) transaction XDR, ready to sign. */
  xdr: string;
  /** Return value of the call as a native JS value (from simulation). */
  result: unknown;
}

function simulationError(
  sim: SorobanRpc.Api.SimulateTransactionResponse,
): string | null {
  if (SorobanRpc.Api.isSimulationError(sim)) return sim.error;
  return null;
}

/** The source account a read-only call simulates from (never signs, never pays). */
async function readSourceAccount(): Promise<Account> {
  if (READONLY_SOURCE === SIMULATION_ONLY_SOURCE) return new Account(READONLY_SOURCE, "0");

  try {
    return await server.getAccount(READONLY_SOURCE);
  } catch {
    throw new ContractReadError(
      "unavailable",
      "Could not load the read-only source account. Check the Stellar network connection.",
    );
  }
}

/**
 * Build and simulate a contract call from `account`, returning the transaction
 * (for assembly) and the decoded return value.
 *
 * Every failure mode is normalized to `ContractReadError`, so callers can tell
 * "not found" from "unavailable" instead of re-parsing host strings.
 */
async function simulateContractCall(
  account: Account,
  contractId: string,
  method: string,
  args: xdr.ScVal[],
): Promise<{
  tx: ReturnType<TransactionBuilder["build"]>;
  sim: SorobanRpc.Api.SimulateTransactionSuccessResponse;
  result: unknown;
}> {
  if (!contractId) {
    throw new ContractReadError(
      "unavailable",
      "This contract address is not configured (.env)",
    );
  }

  const contract = new Contract(contractId);
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase })
    .addOperation(contract.call(method, ...args))
    .setTimeout(60)
    .build();

  const contractName: ContractErrorContract = contractId === CONTRACT_ADDRESSES.reputation
    ? "reputation"
    : contractId === CONTRACT_ADDRESSES.dispute ? "dispute" : "escrow";
  let sim: SorobanRpc.Api.SimulateTransactionResponse;
  try {
    sim = await server.simulateTransaction(tx);
  } catch (e) {
    // Transport failure (offline, DNS, RPC 5xx): no answer was received.
    throw asReadError(e, contractName);
  }

  const err = simulationError(sim);
  if (err) throw new ContractReadError(classifyReadFailure(err, contractName), friendlyError(err, contractName));

  const success = sim as SorobanRpc.Api.SimulateTransactionSuccessResponse;
  const result = success.result?.retval ? scValToNative(success.result.retval) : undefined;
  return { tx, sim: success, result };
}

/**
 * Build a contract call for a **write**, simulate it to get the footprint +
 * fees, and return the assembled XDR plus the simulated return value.
 *
 * Writes are paid for by the user, so this loads their real account: an
 * unfunded account cannot submit, and the read-only source must never sign.
 * Public reads use `readContract` instead.
 */
export async function buildContractCall(
  sourcePublicKey: string,
  contractId: string,
  method: string,
  args: xdr.ScVal[],
): Promise<BuiltTransaction> {
  const account = await server.getAccount(sourcePublicKey);
  const { tx, sim, result } = await simulateContractCall(account, contractId, method, args);
  const assembled = SorobanRpc.assembleTransaction(tx, sim).build();

  return { xdr: assembled.toXDR(), result };
}

/**
 * Read-only call: simulate from the read-only source, decode the result. No
 * signing, no wallet, no account lookup — a shared link renders for a visitor.
 *
 * Rejects with `ContractReadError` (`kind` = not-found | unavailable | unknown).
 */
export async function readContract<T>(
  contractId: string,
  method: string,
  args: xdr.ScVal[],
): Promise<T> {
  const account = await readSourceAccount();
  const { result } = await simulateContractCall(account, contractId, method, args);
  return result as T;
}

export interface PollTransactionOptions {
  /** Multiplier applied after each NOT_FOUND/RPC retry (default 2). */
  backoffFactor?: number;
  /** Upper bound for the per-attempt wait (default `delayMs * 8`). */
  maxDelayMs?: number;
  /** Overall deadline in milliseconds; throws a timeout once exceeded. */
  timeoutMs?: number;
  /** Cancels in-flight waits and stops polling (component unmount). */
  signal?: AbortSignal;
}

function abortError(): Error {
  const error = new Error("Transaction polling cancelled");
  error.name = "AbortError";
  return error;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Poll until the transaction is included in a ledger.
 *
 * Waits grow exponentially (bounded by `maxDelayMs`), RPC exceptions are
 * retried until the attempt/time budget runs out and surfaced as classified
 * errors, and an AbortSignal cancels pending timer waits (so unmounting does
 * not leak timers). A missing ledger entry after the budget throws a
 * retryable `poll-timeout` SubmissionError.
 */
export async function pollTransaction(
  hash: string,
  attempts = 15,
  delayMs = 1500,
  options: PollTransactionOptions = {},
): Promise<SorobanRpc.Api.GetTransactionResponse> {
  const {
    backoffFactor = 2,
    maxDelayMs = Math.max(delayMs, delayMs * 8),
    timeoutMs,
    signal,
  } = options;
  const deadline = timeoutMs !== undefined ? Date.now() + timeoutMs : null;
  let currentDelay = delayMs;
  let lastError: unknown = null;

  for (let i = 0; i < attempts; i++) {
    if (signal?.aborted) throw abortError();
    if (deadline !== null && Date.now() >= deadline) {
      throw new SubmissionError(
        "poll-timeout",
        `Transaction ${hash} was not confirmed before the timeout.`,
        { hash, retryable: true },
      );
    }
    try {
      const res = await server.getTransaction(hash);
      if (signal?.aborted) throw abortError();
      if (res.status !== SorobanRpc.Api.GetTransactionStatus.NOT_FOUND) {
        return res;
      }
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      lastError = error;
    }

    if (i === attempts - 1) break;
    let waitMs = Math.min(currentDelay, maxDelayMs);
    if (deadline !== null) {
      waitMs = Math.min(waitMs, Math.max(0, deadline - Date.now()));
    }
    await abortableDelay(waitMs, signal);
    currentDelay = Math.min(
      Math.max(1, Math.round(currentDelay * backoffFactor)),
      maxDelayMs,
    );
  }

  if (lastError) {
    const message = lastError instanceof Error ? lastError.message : String(lastError);
    throw new SubmissionError(
      "network",
      `Transaction ${hash} status could not be confirmed: ${message}`,
      { hash, retryable: true, cause: lastError },
    );
  }
  throw new SubmissionError(
    "poll-timeout",
    `Transaction ${hash} not confirmed after ${attempts} attempts`,
    { hash, retryable: true },
  );
}

/**
 * Extract the XDR transaction result code (e.g. `txSuccess`, `txFailed`,
 * `txBadSeq`) from a parsed result or base64 result XDR.
 */
export function transactionResultCode(result: unknown): string | null {
  if (!result) return null;
  try {
    let decoded: unknown = result;
    if (typeof result === "string") {
      decoded = xdr.TransactionResult.fromXDR(result, "base64");
    }
    const holder = decoded as { result?: () => { switch?: () => { name?: string } } };
    if (typeof holder?.result !== "function") return null;
    const code = holder.result().switch?.().name;
    return typeof code === "string" ? code : null;
  } catch {
    if (typeof result === "string") {
      try {
        const binary = atob(result);
        if (binary.length >= 12) {
          let switchValue = 0;
          for (let i = 8; i < 12; i++) {
            switchValue = (switchValue << 8) | binary.charCodeAt(i);
          }
          const names: Record<number, string> = {
            1: "txFeeBumpInnerSuccess",
            "-13": "txFeeBumpInnerFailed",
            0: "txSuccess",
            "-1": "txFailed",
            "-2": "txTooEarly",
            "-3": "txTooLate",
            "-4": "txMissingOperation",
            "-5": "txBadSeq",
            "-6": "txBadAuth",
            "-7": "txInsufficientBalance",
            "-8": "txNoAccount",
            "-9": "txInsufficientFee",
            "-10": "txBadAuthExtra",
            "-11": "txInternalError",
            "-12": "txNotSupported",
            "-14": "txBadSponsorship",
            "-15": "txBadMinSeqAgeOrGap",
            "-16": "txMalformed",
            "-17": "txSorobanInvalid",
          };
          return names[switchValue] ?? null;
        }
      } catch {
        // Not valid base64 result XDR.
      }
    }
    return null;
  }
}

/**
 * Generate a SEP-0007 transaction signing URI.
 *
 * Scheme: `web+stellar:tx?xdr=...` with the account (`pubkey`), network
 * (`network_passphrase`, defaulting to this app's active network) and optional
 * callback/return/msg/origin metadata understood by SEP-0007 wallets.
 *
 * Compatibility: LOBSTR and Solar accept `xdr`, `pubkey`, `network_passphrase`
 * and `callback`; `return_url` is included for wallets that support returning
 * to the originating page. Wallets that ignore unknown query parameters still
 * receive a valid `web+stellar:tx` request.
 */
export interface Sep0007Options {
  /** Account the transaction should be signed for. */
  pubkey?: string;
  /** `url:...` callback the signing service can POST the signed XDR to. */
  callback?: string;
  /** Optional URL the wallet should return the user to. */
  returnUrl?: string;
  /** Network passphrase; defaults to the app's active network. */
  networkPassphrase?: string;
  /** Short message shown to the signer. */
  msg?: string;
  /** Origin domain of the requesting app. */
  originDomain?: string;
}

export function generateSep0007Uri(
  xdrString: string,
  options: Sep0007Options = {},
): string {
  const params = new URLSearchParams();
  params.set("xdr", xdrString);
  if (options.pubkey) {
    params.set("pubkey", options.pubkey);
  }
  params.set("network_passphrase", options.networkPassphrase ?? networkPassphrase);
  if (options.callback) {
    params.set("callback", options.callback);
  }
  if (options.returnUrl) {
    params.set("return_url", options.returnUrl);
  }
  if (options.msg) {
    params.set("msg", options.msg);
  }
  if (options.originDomain) {
    params.set("origin_domain", options.originDomain);
  }
  return `web+stellar:tx?${params.toString()}`;
}

/**
 * Safely extract the transaction hash from an XDR string without requiring signatures.
 * In the Stellar protocol, transaction hashes are derived from the transaction envelope body
 * and network passphrase, remaining invariant before and after signing.
 */
export function getTransactionHashFromXdr(
  xdrString: string,
  passphrase = networkPassphrase,
): string | null {
  try {
    return TransactionBuilder.fromXDR(xdrString, passphrase).hash().toString("hex");
  } catch {
    return null;
  }
}

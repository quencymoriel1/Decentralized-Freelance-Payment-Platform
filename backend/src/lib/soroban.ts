/**
 * soroban.ts
 *
 * The one Soroban RPC client and the one transaction builder the API uses.
 *
 * Every route that hands the client an unsigned transaction does the same four
 * things: fetch the source account, build a single-operation transaction,
 * simulate it so the footprint and fees are correct, and assemble the result
 * into XDR. That sequence used to be copied into `routes/escrow.ts`,
 * `routes/disputes.ts` and twice into `routes/reputation.ts` (issue #36). A fix
 * to one copy — a different timeout, a new fee strategy, a missing simulation
 * check — would not reach the others, and a contract error could surface as a
 * raw `HostError` from whichever copy had not learned to translate it.
 *
 * Keeping it here also means one `server` instance, so a change to the RPC URL
 * or a future transport tweak applies everywhere at once.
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
import { config } from "../config";
import { friendlyContractError } from "./contractErrors";
import { AppError } from "../middleware/errorHandler";

/** The single RPC client for the configured Soroban network. */
export const sorobanServer = new SorobanRpc.Server(config.SOROBAN_RPC_URL);

/**
 * Check connectivity and responsiveness of the configured Soroban RPC endpoint (issue #268).
 * Executes getLatestLedger() with a 3-second timeout guard.
 */
export async function checkSorobanRpcHealth(server: SorobanRpc.Server = sorobanServer): Promise<boolean> {
  try {
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("Soroban RPC health check timed out")), 3000),
    );
    await Promise.race([server.getLatestLedger(), timeout]);
    return true;
  } catch {
    return false;
  }
}

/** The passphrase the transaction must be signed against. */
export const networkPassphrase =
  config.STELLAR_NETWORK === "mainnet" ? Networks.PUBLIC : Networks.TESTNET;

export interface BuildTxOptions {
  /**
   * The error table of the contract being called (`ESCROW_ERROR_MESSAGES`,
   * `DISPUTE_ERROR_MESSAGES`, `REPUTATION_ERROR_MESSAGES`). A contract rejection
   * is a caller mistake — wrong state, not a party — so it is answered as a
   * named 400 rather than a raw host string. Omit it for a contract whose
   * errors have no table yet; the generic translation still applies.
   */
  messages?: Record<number, string>;
  /**
   * Optional prefix for the 400 message. `reputation.ts` historically prefixed
   * its simulation failures with "Simulation failed: "; keeping the option
   * preserves that response text while the implementation is shared.
   */
  errorPrefix?: string;
}

/**
 * Build and simulate a single-operation Soroban transaction, returning the
 * assembled XDR for the wallet to sign.
 *
 * A simulation error is thrown as an `AppError(400)`, so the error handler
 * returns a client-facing message and the route never persists state for a
 * transaction that could not succeed.
 */
export async function buildTx(
  sourceAddress: string,
  operation: xdr.Operation,
  options: BuildTxOptions = {},
): Promise<string> {
  const account = await sorobanServer.getAccount(sourceAddress);
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase })
    .addOperation(operation)
    .setTimeout(30)
    .build();

  const simulation = await sorobanServer.simulateTransaction(tx);
  if ("error" in simulation) {
    const friendly = friendlyContractError(simulation.error, options.messages);
    throw new AppError(
      400,
      options.errorPrefix ? `${options.errorPrefix}: ${friendly}` : friendly,
    );
  }

  return SorobanRpc.assembleTransaction(tx, simulation).build().toXDR();
}

/** Read-only source account used for simulation-only contract view calls. */
export const SIMULATION_ONLY_SOURCE =
  "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

/**
 * Simulate a contract view call and decode its return value.
 *
 * Returns `null` when the contract rejects the call (for example `NotFound` on
 * a missing dispute) so callers can answer "not found" without treating it as
 * an RPC outage. A transport failure is surfaced as a typed 503 instead.
 */
export async function readContractView(
  contractId: string,
  method: string,
  args: xdr.ScVal[] = [],
  server: SorobanRpc.Server = sorobanServer,
): Promise<unknown | null> {
  let tx;
  try {
    tx = new TransactionBuilder(new Account(SIMULATION_ONLY_SOURCE, "0"), {
      fee: BASE_FEE,
      networkPassphrase,
    })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(30)
      .build();
  } catch (err) {
    throw new AppError(
      500,
      `Could not build ${method} read: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let simulation: Awaited<ReturnType<SorobanRpc.Server["simulateTransaction"]>>;
  try {
    simulation = await server.simulateTransaction(tx);
  } catch (err) {
    throw new AppError(
      503,
      `Soroban RPC is unavailable while reading ${method}: ${
        err instanceof Error ? err.message : String(err)
      }`,
      "SERVICE_UNAVAILABLE",
    );
  }

  if (!simulation || "error" in simulation) return null;
  const retval = (simulation as { result?: { retval?: xdr.ScVal } }).result?.retval;
  if (!retval) return null;
  try {
    return scValToNative(retval);
  } catch {
    return null;
  }
}

/**
 * Normalized on-chain escrow state as returned by the escrow contract's
 * `get_escrow` view. Field names mirror the contract's struct so the sync
 * route can compare them against the job row without guessing at shapes.
 */
export interface OnChainEscrowState {
  /** Escrow id as a bigint (contract u64). */
  id: bigint;
  /** Client (funder) address. */
  client: string;
  /** Freelancer address, when the contract binds one at creation. */
  freelancer: string | null;
  /** Token contract address the escrow is denominated in. */
  token: string;
  /** Milestone amounts, in token base units. */
  milestones: bigint[];
  /** Raw status value as returned by the contract (number or string). */
  status: number | string;
  /** Optional total amount, when the contract exposes it directly. */
  totalAmount?: bigint;
}

/** Status values the escrow contract uses for a funded escrow. */
const FUNDED_STATUS_VALUES = new Set<string>(["1", "funded", "Funded", "FUNDED"]);

function toBigIntOrNull(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isFinite(value)) return BigInt(Math.trunc(value));
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  return null;
}

function toAddressOrNull(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) return value;
  if (value && typeof value === "object" && "toString" in value) {
    const str = String(value);
    return str.length > 0 ? str : null;
  }
  return null;
}

/**
 * Read an escrow's on-chain state via the escrow contract's `get_escrow` view.
 *
 * Returns `null` when the escrow does not exist (the contract rejects the view
 * call) or when the returned value cannot be normalized. A Soroban RPC outage
 * is surfaced as a typed 503 `AppError` by `readContractView`, so callers can
 * distinguish "not found" from "could not verify".
 */
export async function readOnChainEscrow(
  escrowContractId: string,
  escrowId: bigint | number | string,
  server: SorobanRpc.Server = sorobanServer,
): Promise<OnChainEscrowState | null> {
  const id = toBigIntOrNull(escrowId);
  if (id === null || id < 0n) return null;

  const raw = await readContractView(
    escrowContractId,
    "get_escrow",
    [xdr.ScVal.scvU64(xdr.Uint64.fromString(id.toString()))],
    server,
  );
  if (raw === null || raw === undefined) return null;

  // The contract may return a struct (object) or a positional array.
  let record: Record<string, unknown>;
  if (Array.isArray(raw)) {
    record = {
      id: raw[0],
      client: raw[1],
      freelancer: raw[2],
      token: raw[3],
      milestones: raw[4],
      status: raw[5],
      totalAmount: raw[6],
    };
  } else if (typeof raw === "object") {
    record = raw as Record<string, unknown>;
  } else {
    return null;
  }

  const client = toAddressOrNull(record.client);
  const token = toAddressOrNull(record.token);
  const status = record.status;
  if (!client || !token || status === undefined || status === null) return null;

  const rawMilestones = record.milestones;
  const milestones: bigint[] = [];
  if (Array.isArray(rawMilestones)) {
    for (const entry of rawMilestones) {
      // Milestones may be plain amounts or structs carrying an `amount` field.
      const amount =
        entry && typeof entry === "object" && !Array.isArray(entry)
          ? toBigIntOrNull((entry as Record<string, unknown>).amount)
          : toBigIntOrNull(entry);
      if (amount === null) return null;
      milestones.push(amount);
    }
  } else if (rawMilestones !== undefined && rawMilestones !== null) {
    return null;
  }

  const totalAmount = toBigIntOrNull(record.total_amount ?? record.totalAmount);

  return {
    id,
    client,
    freelancer: toAddressOrNull(record.freelancer),
    token,
    milestones,
    status: typeof status === "number" || typeof status === "string" ? status : String(status),
    ...(totalAmount !== null ? { totalAmount } : {}),
  };
}

/** True when the contract status value represents a funded escrow. */
export function isEscrowFunded(state: Pick<OnChainEscrowState, "status">): boolean {
  return FUNDED_STATUS_VALUES.has(String(state.status));
}

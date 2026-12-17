/**
 * useEscrow.ts
 *
 * React hook that wraps all escrow / reputation contract interactions.
 *
 * Every write follows the same pipeline (see lib/stellar.ts):
 *   build → simulate → assemble → sign (Freighter) → submit → poll
 * Reads are signed-free *and wallet-free*: they simulate from the read-only
 * source in lib/stellar.ts, so a shared /jobs/:id or /profile/:address link
 * renders before anyone connects. They reject with a `ContractReadError` whose
 * `kind` separates "not found" from "unavailable" (issue #108).
 *
 * Contributor Notes:
 * - Amounts are i128 base units. Use `toStroops`/`fromStroops` for display and
 *   `parseAmountToBaseUnits` for user input (issue #499). Never convert a
 *   monetary amount through a JS `number`.
 * - `createAndFund` runs two transactions (create then fund) because the
 *   contracts keep them separate on purpose.
 * - In-flight operations are tracked per target (kind + key), so unrelated
 *   buttons stay enabled and a target cannot be submitted twice.
 * - Every write reports its lifecycle through `useToasts` (building → signing →
 *   confirmed / failed) so feedback survives navigation, and a failure carries
 *   the same mapped contract-error message the inline error shows (issue #60).
 * - A read must never go through `run()`: that helper calls `connect()`. Reads
 *   use `runRead()`, which needs no wallet and never toasts.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import {
  CONTRACT_ADDRESSES,
  buildContractCall,
  getTransactionHashFromXdr,
  milestonesToScVal,
  networkPassphrase,
  pollTransaction,
  readContract,
  scAddress,
  scI128,
  scString,
  scU32,
  scU64,
  server,
  type MilestoneInput,
} from "../lib/stellar";
import {
  ContractCallError,
  ContractReadError,
  SubmissionError,
  asReadError,
  friendlyError,
  parseContractErrorCode,
  type ContractErrorContract,
  type SubmissionFailureKind,
} from "../lib/errors";
import {
  assetForContractId,
  formatAmount,
  parseAmountToBaseUnits,
  type AssetMetadata,
} from "../lib/assets";
import { useToasts, type ToastMeta } from "./toast-context";
import { useWallet } from "./wallet-context";

export interface MilestoneView {
  amount: bigint;
  released: boolean;
  released_amount: bigint;
  deadline: bigint;
}

export interface EscrowView {
  client: string;
  freelancer: string;
  token: string;
  total_amount: bigint;
  milestones: MilestoneView[];
  status: string;
  created_at: bigint;
  expiry: bigint;
}

export interface ReputationView {
  /** Weight-summed score; average = total_score / weight. */
  total_score: bigint;
  /** Sum of the weights (escrow amounts) behind the counted ratings. */
  weight: bigint;
  count: bigint;
}

export interface DisputeContractData {
  escrow_id: bigint;
  escrow_contract: string;
  raised_by: string;
  reason: string;
  status: string;
  raised_at: bigint;
  client_share: bigint;
  freelancer_share: bigint;
}

export function normalizeDisputeStatus(status: unknown): string {
  if (Array.isArray(status) && status.length === 1 && typeof status[0] === "string") {
    return status[0];
  }
  return typeof status === "string" ? status : "Unknown";
}

/** A submitted transaction's hash plus its decoded return value. */
export interface SubmitResult {
  hash: string;
  result: unknown;
}

/** Callback progress after the `create` transaction confirms, before `fund`. */
export interface CreateAndFundProgress {
  id: bigint;
  createHash: string;
}

/** Result of `createAndFund`; `hash` is the (last) `fund` transaction. */
export interface CreateAndFundResult {
  id: bigint;
  hash: string;
  createHash?: string;
}

/**
 * Result of `openDispute`. `hash` is the `dispute.raise` transaction (the one
 * that actually creates the dispute); `disputeId` is the id the contract
 * returned for it, which is what `POST /api/disputes/:id/sync` records and what
 * `dispute.arbitrate` needs to resolve the dispute.
 */
export interface OpenDisputeResult {
  hash: string;
  disputeId: bigint;
}

/** Optional progress hooks so callers can persist each on-chain stage (#509). */
export interface OpenDisputeOptions {
  onOpened?: (progress: { openTxHash: string }) => void | Promise<void>;
  onRaised?: (progress: { raiseTxHash: string; disputeId: bigint }) => void | Promise<void>;
}

/**
 * The kinds of state-changing operation the hook can have in flight. Reads are
 * not here: they are public, so they are not tracked as an operation and never
 * gate a background poll.
 */
export type OpKind =
  | "create"
  | "fund"
  | "release"
  | "dispute"
  | "resolve"
  | "reclaim"
  | "rate"
  | "cancel";

const WRITE_KINDS: OpKind[] = [
  "create",
  "fund",
  "release",
  "dispute",
  "resolve",
  "reclaim",
  "rate",
  "cancel",
];

/**
 * `scValToNative` decodes the escrow's unit-enum `status` as a one-element array
 * (`["Active"]`), while `EscrowView` promises a string and every caller compares
 * it to one. Left unwrapped, the page's status badge and action gating
 * (`status === "Active"`) silently never match a real, on-chain escrow, so a
 * live client would never see the Release button.
 *
 * Normalizing at the read boundary keeps the view honest for every consumer,
 * and tolerates a string from an already-normalized source.
 */
export function normalizeEscrowView(view: EscrowView): EscrowView {
  const status: unknown = view.status;
  if (Array.isArray(status) && status.length === 1 && typeof status[0] === "string") {
    return { ...view, status: status[0] };
  }
  return view;
}

/**
 * The last operation that failed, so a caller can react to a specific contract
 * error (e.g. hide the rating form when the contract returns `AlreadyRated`)
 * without re-parsing the friendly message.
 */
export interface FailureInfo {
  kind: OpKind;
  /** The `#[contracterror]` discriminant, or `null` for a non-contract error. */
  code: number | null;
}

/** A monetary amount accepted by the hook: base units (bigint) or a decimal string. */
export type AmountInput = bigint | string;

/** Signed 128-bit integer bounds (Soroban `i128`). */
const I128_MIN = -(1n << 127n);
const I128_MAX = (1n << 127n) - 1n;

/**
 * Resolve the configured decimals for a token contract id. Falls back to the
 * canonical asset metadata when the token is unknown, and never assumes 7.
 */
function resolveAssetDecimals(token: string): number {
  const asset = assetForContractId(token);
  if (asset) return asset.decimals;
  throw new Error(
    `Unknown asset contract ${token}: cannot determine token decimals for amount parsing.`,
  );
}

/**
 * Parse a monetary amount into i128 base units using the asset's configured
 * decimals. Accepts a `bigint` (already base units) or a strict decimal string.
 * Rejects excess fractional precision, scientific notation, negatives and
 * values outside the i128 range instead of truncating or rounding.
 */
export function parseAmountInput(
  input: AmountInput,
  decimals: number,
  options?: { allowZero?: boolean; label?: string },
): bigint {
  const label = options?.label ?? "Amount";
  let baseUnits: bigint;

  if (typeof input === "bigint") {
    baseUnits = input;
  } else if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) {
      throw new Error(`${label} is required.`);
    }
    if (/[eE]/.test(trimmed)) {
      throw new Error(`${label} must be a plain decimal value (scientific notation is not allowed).`);
    }
    if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      throw new Error(`${label} must be a valid decimal number.`);
    }
    if (trimmed.startsWith("-")) {
      throw new Error(`${label} cannot be negative.`);
    }
    const [wholePart, fracPart = ""] = trimmed.split(".");
    if (fracPart.length > decimals) {
      throw new Error(
        `${label} has ${fracPart.length} decimal places but this asset supports at most ${decimals}.`,
      );
    }
    const paddedFrac = fracPart.padEnd(decimals, "0");
    const digits = `${wholePart}${paddedFrac}`.replace(/^0+(?=\d)/, "");
    baseUnits = BigInt(digits || "0");
  } else {
    throw new Error(`${label} must be a decimal string or bigint base units.`);
  }

  if (baseUnits < 0n) {
    throw new Error(`${label} cannot be negative.`);
  }
  if (!options?.allowZero && baseUnits === 0n) {
    throw new Error(`${label} must be greater than zero.`);
  }
  if (baseUnits > I128_MAX || baseUnits < I128_MIN) {
    throw new Error(`${label} exceeds the maximum supported value.`);
  }
  return baseUnits;
}

const SUBMIT_CONFIRM_TIMEOUT_MS = 90_000;

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return String(error);
  } catch {
    return "";
  }
}

function isNetworkGuardMessage(text: string): boolean {
  return /^(?:network mismatch|signing cancelled):/i.test(text.trim());
}

function isWalletRejection(text: string): boolean {
  return /\b(?:rejected|declined|denied|cancell?ed)\b/i.test(text);
}

const TX_RESULT_SWITCH_NAMES: Record<number, string> = {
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

function decodeResultSwitchFromBase64(value: string): string | null {
  try {
    const binary = atob(value);
    if (binary.length < 12) return null;
    let switchValue = 0;
    for (let i = 8; i < 12; i++) {
      switchValue = (switchValue << 8) | binary.charCodeAt(i);
    }
    return TX_RESULT_SWITCH_NAMES[switchValue] ?? null;
  } catch {
    return null;
  }
}

function decodeResultXdr(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === "string") {
    const fallback = decodeResultSwitchFromBase64(value);
    if (fallback) return fallback;
  }
  try {
    let decoded: unknown = value;
    if (typeof value === "string") {
      const resultType = (
        xdr as unknown as {
          TransactionResult?: {
            fromXDR: (input: string, encoding: string) => unknown;
          };
        }
      ).TransactionResult;
      if (!resultType?.fromXDR) return null;
      decoded = resultType.fromXDR(value, "base64");
    }
    const holder = decoded as {
      result?: () => { switch?: () => { name?: string } };
    };
    if (typeof holder?.result !== "function") return null;
    const code = holder.result().switch?.().name;
    return typeof code === "string" ? code : null;
  } catch {
    return null;
  }
}

function receiptResultCode(receipt: unknown): string | null {
  if (!receipt || typeof receipt !== "object") return null;
  const holder = receipt as Record<string, unknown>;
  if (typeof holder.resultCode === "string") return holder.resultCode;
  if (holder.resultXdr) {
    const decoded = decodeResultXdr(holder.resultXdr);
    if (decoded) return decoded;
    if (typeof holder.resultXdr === "string") {
      const trimmed = holder.resultXdr.trim();
      if (trimmed && trimmed.length <= 80 && !/^[A-Za-z0-9+/=]+$/.test(trimmed)) {
        return trimmed;
      }
    }
  }
  if (typeof holder.result === "string") return holder.result;
  return null;
}

function sendErrorResultCode(value: unknown): string | null {
  const decoded = decodeResultXdr(value);
  if (decoded) return decoded;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed && trimmed.length <= 120 && !/[\n{}]/.test(trimmed)) return trimmed;
  }
  return null;
}

interface SubmissionContext {
  pk: string;
  contractId: string;
  method: string;
  args: xdr.ScVal[];
  label: string;
  meta?: ToastMeta;
  opKind?: OpKind;
  opKey?: string;
  hash?: string;
  acceptedHash?: string;
  acceptedPending?: boolean;
  signedXdr?: string;
  result?: unknown;
}

export function useEscrow() {
  const { publicKey, connect, sign } = useWallet();
  const { start: startToast, update: updateToast } = useToasts();
  const [pendingOps, setPendingOps] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [lastFailure, setLastFailure] = useState<FailureInfo | null>(null);
  const [submissionError, setSubmissionError] = useState<SubmissionError | null>(null);
  // Source of truth for in-flight ops; the state mirrors it for rendering, and
  // the ref stays current inside async callbacks (e.g. the poll in JobDetail).
  const pendingRef = useRef<Set<string>>(new Set());
  const lastSubmissionRef = useRef<SubmissionContext | null>(null);
  const retryingRef = useRef(false);
  const activeOpsRef = useRef<Array<{ kind: OpKind; key: string }>>([]);
  const pollControllersRef = useRef<Set<AbortController>>(new Set());

  useEffect(() => {
    const controllers = pollControllersRef.current;
    return () => {
      for (const controller of controllers) controller.abort();
      controllers.clear();
    };
  }, []);

  const syncPending = useCallback(() => {
    setPendingOps([...pendingRef.current]);
  }, []);

  /** Run an operation, guarding against a duplicate start for the same target. */
  const run = useCallback(
    async <T>(
      kind: OpKind,
      key: string,
      fn: (pk: string) => Promise<T>,
    ): Promise<T | undefined> => {
      const id = `${kind}:${key}`;
      if (pendingRef.current.has(id)) return undefined; // double-submit guard

      pendingRef.current.add(id);
      syncPending();
      setError(null);
      setLastFailure(null);
      setSubmissionError(null);
      const activeOp = { kind, key };
      activeOpsRef.current.push(activeOp);
      try {
        const pk = publicKey ?? (await connect());
        if (!pk) throw new Error("Wallet not connected");
        return await fn(pk);
      } catch (e) {
        // openDispute can fail in either escrow or dispute; preserve the actual source.
        const contract: ContractErrorContract = e instanceof ContractCallError
          ? e.contract
          : e instanceof SubmissionError && e.contractCode !== undefined && e.contractCode !== null
            ? kind === "rate" ? "reputation" : "escrow"
            : kind === "rate" ? "reputation" : "escrow";
        setError(friendlyError(e, contract));
        setLastFailure({
          kind,
          code: e instanceof SubmissionError
            ? e.contractCode ?? parseContractErrorCode(e.message)
            : parseContractErrorCode(e instanceof Error ? e.message : String(e)),
        });
        if (e instanceof SubmissionError) setSubmissionError(e);
        return undefined;
      } finally {
        const index = activeOpsRef.current.lastIndexOf(activeOp);
        if (index >= 0) activeOpsRef.current.splice(index, 1);
        pendingRef.current.delete(id);
        syncPending();
      }
    },
    [publicKey, connect, syncPending],
  );

  /** Is an operation in flight? Narrow by `kind` and/or exact `key`. */
  const isPending = useCallback(
    (kind?: OpKind, key?: string) => {
      if (!kind) return pendingOps.length > 0;
      if (key === undefined) return pendingOps.some((id) => id.startsWith(`${kind}:`));
      return pendingOps.includes(`${kind}:${key}`);
    },
    [pendingOps],
  );

  /** Is any state-changing write pending? Used to pause background polling. */
  const hasPendingWrite = useCallback(
    () => [...pendingRef.current].some((id) => WRITE_KINDS.some((k) => id.startsWith(`${k}:`))),
    [],
  );

  /**
   * Run a public read. `escrow.get`, `escrow.dispute_deadline` and
   * `reputation.get_aggregate` are open views: they need no wallet, so this
   * bypasses `run()` and its `connect()` call entirely.
   *
   * Failures are normalized to `ContractReadError` and left to the caller — each
   * page renders its own not-found/unavailable state — and stale write errors are
   * cleared, because a read succeeding proves the network is reachable.
   */
  const runRead = useCallback(async <T,>(fn: () => Promise<T>): Promise<T> => {
    setError(null);
    try {
      return await fn();
    } catch (e) {
      throw asReadError(e);
    }
  }, []);

  /**
   * Submit a state-changing contract call. Returns the transaction hash and the
   * decoded return value so callers can link to the explorer.
   *
   * The transaction's progress is reported as one toast that advances in place,
   * so the three stages the user cares about — building, waiting for the wallet
   * to sign, and the outcome — appear without stacking up. On failure the toast
   * carries the mapped contract-error message (the same one the inline error
   * shows) and the error still propagates to `run`.
   */
  const executeSubmit = useCallback(
    async (
      pk: string,
      contractId: string,
      method: string,
      args: xdr.ScVal[],
      label: string,
      meta?: ToastMeta,
      opInfo?: { kind?: OpKind; key?: string },
    ): Promise<SubmitResult> => {
      const contract: ContractErrorContract =
        contractId === CONTRACT_ADDRESSES.reputation
          ? "reputation"
          : contractId === CONTRACT_ADDRESSES.dispute
            ? "dispute"
            : "escrow";
      const activeOp = opInfo ? undefined : activeOpsRef.current[activeOpsRef.current.length - 1];
      const context: SubmissionContext = {
        pk,
        contractId,
        method,
        args,
        label,
        meta,
        opKind: opInfo?.kind ?? activeOp?.kind,
        opKey: opInfo?.key ?? activeOp?.key,
      };
      lastSubmissionRef.current = context;
      const toastId = startToast(`Building ${label} transaction…`, meta);

      try {
        let built: Awaited<ReturnType<typeof buildContractCall>>;
        try {
          built = await buildContractCall(pk, contractId, method, args);
        } catch (e) {
          const raw = errorText(e);
          const code = parseContractErrorCode(raw);
          const friendly = friendlyError(e, contract);
          throw new SubmissionError("simulation", friendly, {
            retryable: true,
            contractCode: code,
            cause: e,
          });
        }
        const txHash = getTransactionHashFromXdr(built.xdr);
        context.hash = txHash ?? undefined;
        context.result = built.result;
        updateToast(toastId, "signing", `Awaiting signature for ${label}…`, undefined, built.xdr, meta);

        let signed: string;
        try {
          signed = await sign(built.xdr);
        } catch (e) {
          const raw = errorText(e);
          if (isNetworkGuardMessage(raw)) {
            throw new SubmissionError("signing", raw.trim(), {
              retryable: true,
              hash: txHash ?? undefined,
              cause: e,
            });
          }
          const rejected = isWalletRejection(raw);
          const kind: SubmissionFailureKind = rejected ? "rejected" : "signing";
          const friendly = rejected
            ? "The wallet request was cancelled."
            : friendlyError(e, contract);
          throw new SubmissionError(kind, friendly, {
            retryable: true,
            hash: txHash ?? undefined,
            cause: e,
          });
        }
        context.signedXdr = signed;

        let tx: ReturnType<typeof TransactionBuilder.fromXDR>;
        try {
          tx = TransactionBuilder.fromXDR(signed, networkPassphrase);
        } catch (e) {
          throw new SubmissionError(
            "assembly",
            "The signed transaction could not be prepared for submission.",
            { retryable: true, hash: txHash ?? undefined, signedXdr: signed, cause: e },
          );
        }

        let sent: Awaited<ReturnType<typeof server.sendTransaction>>;
        try {
          sent = await server.sendTransaction(tx);
        } catch (e) {
          const reason = errorText(e);
          throw new SubmissionError(
            "network",
            `Transaction was signed but could not be submitted to the network (${reason}). Check the transaction status before retrying.`,
            {
              retryable: true,
              hash: txHash ?? undefined,
              signedXdr: signed,
              cause: e,
            },
          );
        }

        const sendStatus = String((sent as { status?: unknown }).status ?? "").toUpperCase();
        const responseHash = (sent as { hash?: unknown }).hash;
        const acceptedHash =
          typeof responseHash === "string" && responseHash
            ? responseHash
            : txHash ?? undefined;

        if (sendStatus === "ERROR") {
          const errorResult = (sent as { errorResult?: unknown }).errorResult;
          const rawError =
            typeof errorResult === "string"
              ? errorResult
              : errorResult !== undefined
                ? JSON.stringify(errorResult)
                : "";
          const contractCode = parseContractErrorCode(rawError);
          const resultCode = sendErrorResultCode(errorResult);
          const message =
            contractCode !== null
              ? friendlyError(rawError, contract)
              : resultCode
                ? `Transaction rejected by the network (${resultCode}).`
                : "Transaction rejected by the network.";
          throw new SubmissionError("send-error", message, {
            retryable: true,
            hash: acceptedHash,
            signedXdr: signed,
            resultCode: resultCode ?? undefined,
            contractCode,
          });
        }

        if (sendStatus === "TRY_AGAIN_LATER") {
          throw new SubmissionError(
            "try-again-later",
            "The network is busy and did not accept this transaction. Retry in a moment.",
            {
              retryable: true,
              hash: txHash ?? undefined,
              signedXdr: signed,
            },
          );
        }

        if (sendStatus !== "PENDING" && sendStatus !== "DUPLICATE") {
          const resultCode = sendStatus || "UNKNOWN";
          throw new SubmissionError(
            "send-error",
            `Transaction was not accepted by the network (${resultCode}).`,
            {
              retryable: true,
              hash: acceptedHash,
              signedXdr: signed,
              resultCode,
            },
          );
        }

        if (!acceptedHash) {
          throw new SubmissionError(
            "send-error",
            "The network accepted the transaction but did not return a transaction hash.",
            { retryable: true, signedXdr: signed },
          );
        }

        context.acceptedHash = acceptedHash;
        context.acceptedPending = true;
        context.hash = acceptedHash;

        const controller = new AbortController();
        pollControllersRef.current.add(controller);
        let receipt: Awaited<ReturnType<typeof pollTransaction>>;
        try {
          receipt = await pollTransaction(acceptedHash, 15, 1500, {
            backoffFactor: 2,
            maxDelayMs: 10000,
            timeoutMs: SUBMIT_CONFIRM_TIMEOUT_MS,
            signal: controller.signal,
          });
        } catch (e) {
          if (e instanceof SubmissionError && e.kind === "poll-timeout") {
            throw new SubmissionError(
              "poll-timeout",
              `Transaction ${acceptedHash} was submitted but confirmation timed out. Retry the confirmation check before resubmitting.`,
              {
                retryable: true,
                hash: acceptedHash,
                signedXdr: signed,
                cause: e,
              },
            );
          }
          if (e instanceof SubmissionError && e.kind === "network") {
            throw new SubmissionError(
              "network",
              `Lost connection while confirming transaction ${acceptedHash}: ${e.message}. Retry the confirmation check before resubmitting.`,
              {
                retryable: true,
                hash: acceptedHash,
                signedXdr: signed,
                cause: e,
              },
            );
          }
          if (e instanceof Error && e.name === "AbortError") {
            throw new SubmissionError(
              "network",
              `Confirmation polling for transaction ${acceptedHash} was cancelled.`,
              {
                retryable: true,
                hash: acceptedHash,
                signedXdr: signed,
                cause: e,
              },
            );
          }
          const message = errorText(e);
          throw new SubmissionError(
            "network",
            `Lost connection while confirming transaction ${acceptedHash}: ${message}. Retry the confirmation check before resubmitting.`,
            {
              retryable: true,
              hash: acceptedHash,
              signedXdr: signed,
              cause: e,
            },
          );
        } finally {
          pollControllersRef.current.delete(controller);
        }

        const receiptStatus = String(receipt.status);
        if (receiptStatus === "SUCCESS") {
          context.acceptedPending = false;
          setSubmissionError(null);
          lastSubmissionRef.current = null;
          updateToast(toastId, "confirmed", `${label} confirmed`, acceptedHash, undefined, meta);
          return { hash: acceptedHash, result: built.result };
        }

        if (receiptStatus === "FAILED") {
          const resultCode = receiptResultCode(receipt);
          context.acceptedPending = false;
          throw new SubmissionError(
            "transaction-failed",
            resultCode
              ? `Transaction ${acceptedHash} failed on-chain (${resultCode}).`
              : `Transaction ${acceptedHash} failed on-chain (FAILED).`,
            {
              retryable: false,
              hash: acceptedHash,
              signedXdr: signed,
              resultCode: resultCode ?? "FAILED",
            },
          );
        }

        throw new SubmissionError(
          "poll-timeout",
          `Transaction ${acceptedHash} is not confirmed yet (${receiptStatus}). Retry the confirmation check before resubmitting.`,
          {
            retryable: true,
            hash: acceptedHash,
            signedXdr: signed,
            resultCode: receiptStatus,
          },
        );
      } catch (e) {
        const classified =
          e instanceof SubmissionError
            ? e
            : new SubmissionError("simulation", friendlyError(e, contract), {
                retryable: true,
                cause: e,
                contractCode: parseContractErrorCode(errorText(e)),
              });
        if (classified.hash) context.hash = classified.hash;
        if (classified.signedXdr) context.signedXdr = classified.signedXdr;
        lastSubmissionRef.current = context;
        setSubmissionError(classified);
        updateToast(toastId, "failed", friendlyError(classified, contract), undefined, undefined, meta);
        throw classified;
      }
    },
    [sign, startToast, updateToast],
  );

  const submit = useCallback(
    (
      pk: string,
      contractId: string,
      method: string,
      args: xdr.ScVal[],
      label: string,
      meta?: ToastMeta,
    ): Promise<SubmitResult> => executeSubmit(pk, contractId, method, args, label, meta),
    [executeSubmit],
  );

  /**
   * Retry the last failed submission. If the transaction hash was already
   * accepted by the network, this only resumes confirmation polling on that
   * same hash (no duplicate broadcast). Otherwise it rebuilds the call with a
   * fresh simulation/sequence/fee before signing and submitting again.
   */
  const retryLastSubmission = useCallback(async (): Promise<SubmitResult | undefined> => {
    const ctx = lastSubmissionRef.current;
    if (!ctx || retryingRef.current) return undefined;
    retryingRef.current = true;
    setError(null);
    setLastFailure(null);
    setSubmissionError(null);
    try {
      if (ctx.acceptedHash && ctx.acceptedPending) {
        const acceptedHash = ctx.acceptedHash;
        const toastId = startToast(`Checking ${ctx.label} confirmation…`, ctx.meta);
        try {
          const receipt = await pollTransaction(acceptedHash, 5, 1000, {
            backoffFactor: 2,
            maxDelayMs: 8000,
            timeoutMs: 30_000,
          });
          const receiptStatus = String(receipt.status);
          if (receiptStatus === "SUCCESS") {
            ctx.acceptedPending = false;
            lastSubmissionRef.current = null;
            setSubmissionError(null);
            updateToast(toastId, "confirmed", `${ctx.label} confirmed`, acceptedHash, undefined, ctx.meta);
            return { hash: acceptedHash, result: ctx.result };
          }
          if (receiptStatus === "FAILED") {
            const resultCode = receiptResultCode(receipt);
            ctx.acceptedPending = false;
            throw new SubmissionError(
              "transaction-failed",
              resultCode
                ? `Transaction ${acceptedHash} failed on-chain (${resultCode}).`
                : `Transaction ${acceptedHash} failed on-chain (FAILED).`,
              {
                retryable: false,
                hash: acceptedHash,
                signedXdr: ctx.signedXdr,
                resultCode: resultCode ?? "FAILED",
              },
            );
          }
          throw new SubmissionError(
            "poll-timeout",
            `Transaction ${acceptedHash} is still not confirmed (${receiptStatus}).`,
            {
              retryable: true,
              hash: acceptedHash,
              signedXdr: ctx.signedXdr,
              resultCode: receiptStatus,
            },
          );
        } catch (e) {
          const classified =
            e instanceof SubmissionError
              ? e
              : new SubmissionError(
                  "network",
                  `Could not confirm transaction ${acceptedHash}: ${errorText(e)}`,
                  { retryable: true, hash: acceptedHash, signedXdr: ctx.signedXdr, cause: e },
                );
          lastSubmissionRef.current = ctx;
          setSubmissionError(classified);
          setError(classified.message);
          setLastFailure({
            kind: ctx.opKind ?? "release",
            code: classified.contractCode ?? parseContractErrorCode(classified.message),
          });
          updateToast(toastId, "failed", classified.message, undefined, undefined, ctx.meta);
          return undefined;
        }
      }

      try {
        const result = await executeSubmit(
          ctx.pk,
          ctx.contractId,
          ctx.method,
          ctx.args,
          ctx.label,
          ctx.meta,
          { kind: ctx.opKind, key: ctx.opKey },
        );
        setError(null);
        setLastFailure(null);
        setSubmissionError(null);
        return result;
      } catch (e) {
        const classified =
          e instanceof SubmissionError
            ? e
            : new SubmissionError("simulation", friendlyError(e), { cause: e });
        setSubmissionError(classified);
        const contract: ContractErrorContract =
          ctx.contractId === CONTRACT_ADDRESSES.reputation
            ? "reputation"
            : ctx.contractId === CONTRACT_ADDRESSES.dispute
              ? "dispute"
              : "escrow";
        setError(friendlyError(classified, contract));
        setLastFailure({
          kind: ctx.opKind ?? "release",
          code: classified.contractCode ?? parseContractErrorCode(classified.message),
        });
        return undefined;
      }
    } finally {
      retryingRef.current = false;
    }
  }, [executeSubmit, startToast, updateToast]);

  /** Read a single escrow (view). No wallet needed; rejects with a typed error. */
  const getEscrow = useCallback(
    (escrowId: bigint) =>
      runRead(async () =>
        normalizeEscrowView(
          await readContract<EscrowView>(CONTRACT_ADDRESSES.escrow, "get", [scU64(escrowId)]),
        ),
      ),
    [runRead],
  );

  /**
   * Create an escrow and immediately fund it, paying in `token` (a SAC address).
   * Returns the id and the fund hash.
   *
   * Milestone amounts are base units (bigint) or strict decimal strings parsed
   * against the token's configured decimals (issue #499).
   */
  const createAndFund = useCallback(
    (
      freelancer: string,
      token: string,
      milestones: Array<{ amount: AmountInput; deadline?: bigint }>,
      expiry: bigint,
      options?: { onCreated?: (progress: CreateAndFundProgress) => void | Promise<void> },
    ) =>
      run("create", freelancer, async (pk): Promise<CreateAndFundResult> => {
        const escrow = CONTRACT_ADDRESSES.escrow;
        const asset = assetForContractId(token);
        const decimals = resolveAssetDecimals(token);
        const parsedMilestones: MilestoneInput[] = milestones.map((m, index) => ({
          amount: parseAmountInput(m.amount, decimals, {
            label: `Milestone ${index + 1} amount`,
          }),
          deadline: m.deadline,
        }));
        const total = parsedMilestones.reduce((sum, m) => sum + m.amount, 0n);
        const meta: ToastMeta | undefined = asset
          ? {
              assetSymbol: asset.symbol,
              amount: formatAmount(total, asset.decimals),
              assetContractId: token,
            }
          : undefined;

        const created = await submit(
          pk,
          escrow,
          "create",
          [
            scAddress(pk),
            scAddress(freelancer),
            scAddress(token),
            milestonesToScVal(parsedMilestones),
            scU64(expiry),
          ],
          "create escrow",
          meta,
        );
        const id = BigInt(created.result as bigint | number | string);
        // Persist the created escrow before funding so a failed or interrupted
        // fund can resume without creating a second escrow (issue #509).
        await options?.onCreated?.({ id, createHash: created.hash });
        const funded = await submit(pk, escrow, "fund", [scU64(id)], "fund escrow", meta);
        return { id, hash: funded.hash, createHash: created.hash };
      }),
    [run, submit],
  );

  /**
   * Fund an already-created escrow (issue #509 resume path). Never
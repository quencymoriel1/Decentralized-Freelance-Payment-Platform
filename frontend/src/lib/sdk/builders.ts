import type { xdr } from "@stellar/stellar-sdk";
import { scAddress, scI128, scString, scU32, scU64, milestonesToScVal } from "./scval";
import type { CreateArgsInput, UpdateMilestonesArgsInput } from "./types";

/** i128 bounds for contract monetary arguments. */
const I128_MIN = -(1n << 127n);
const I128_MAX = (1n << 127n) - 1n;

/**
 * Strictly parse a monetary amount into base units (bigint) for ScVal encoding.
 *
 * Accepts either:
 *  - a `bigint` already expressed in base units, or
 *  - a decimal string (e.g. "12.3456789") scaled by `decimals`.
 *
 * JS `number` inputs are rejected because they cannot represent large or
 * high-precision amounts without silent loss. Scientific notation, extra
 * fractional digits, negative/zero (when disallowed) and out-of-range i128
 * values are rejected with clear errors.
 */
export function parseAmountToBaseUnits(
  amount: bigint | string,
  decimals: number,
  options: { allowZero?: boolean; allowNegative?: boolean } = {},
): bigint {
  const { allowZero = false, allowNegative = false } = options;

  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new Error(`Invalid asset decimals: ${decimals}`);
  }

  let baseUnits: bigint;

  if (typeof amount === "bigint") {
    baseUnits = amount;
  } else if (typeof amount === "string") {
    const trimmed = amount.trim();
    if (trimmed.length === 0) {
      throw new Error("Amount is required");
    }
    if (/[eE]/.test(trimmed)) {
      throw new Error(`Scientific notation is not allowed for amounts: "${amount}"`);
    }
    const match = /^([+-])?(\d+)(?:\.(\d+))?$/.exec(trimmed);
    if (!match) {
      throw new Error(`Invalid amount format: "${amount}"`);
    }
    const [, sign, whole, frac = ""] = match;
    if (frac.length > decimals) {
      throw new Error(
        `Amount "${amount}" has ${frac.length} fractional digits; asset supports at most ${decimals}`,
      );
    }
    const paddedFrac = frac.padEnd(decimals, "0");
    const digits = `${whole}${paddedFrac}`.replace(/^0+(?=\d)/, "");
    baseUnits = BigInt(digits);
    if (sign === "-") {
      baseUnits = -baseUnits;
    }
  } else {
    throw new Error(
      "Amount must be a decimal string or bigint base units; JS numbers are not accepted",
    );
  }

  if (baseUnits < 0n && !allowNegative) {
    throw new Error("Amount must not be negative");
  }
  if (baseUnits === 0n && !allowZero) {
    throw new Error("Amount must be greater than zero");
  }
  if (baseUnits < I128_MIN || baseUnits > I128_MAX) {
    throw new Error("Amount exceeds i128 contract bounds");
  }

  return baseUnits;
}

/** Normalize a bigint monetary argument, rejecting out-of-range i128 values. */
function requireI128(value: bigint, label: string): bigint {
  if (typeof value !== "bigint") {
    throw new Error(`${label} must be a bigint in base units`);
  }
  if (value < I128_MIN || value > I128_MAX) {
    throw new Error(`${label} exceeds i128 contract bounds`);
  }
  return value;
}

/** `escrow.fund(escrow_id: u64)` */
export function buildFundArgs(escrowId: number | bigint): xdr.ScVal[] {
  return [scU64(escrowId)];
}

/** `escrow.release_milestone(escrow_id: u64, milestone_index: u32)` */
export function buildReleaseMilestoneArgs(
  escrowId: number | bigint,
  milestoneIndex: number,
): xdr.ScVal[] {
  return [scU64(escrowId), scU32(milestoneIndex)];
}

/**
 * `escrow.release_partial(escrow_id: u64, milestone_index: u32, amount: i128)`
 *
 * `amount` must be provided as bigint base units (or a decimal string plus
 * `decimals`); JS numbers are rejected to avoid silent precision loss.
 */
export function buildReleasePartialArgs(
  escrowId: number | bigint,
  milestoneIndex: number,
  amount: bigint | string,
  decimals?: number,
): xdr.ScVal[] {
  const baseUnits =
    typeof amount === "string"
      ? parseAmountToBaseUnits(amount, decimals ?? 7)
      : requireI128(amount, "Release amount");
  return [scU64(escrowId), scU32(milestoneIndex), scI128(baseUnits)];
}

/** `escrow.reclaim_expired(escrow_id: u64)` */
export function buildReclaimArgs(escrowId: number | bigint): xdr.ScVal[] {
  return [scU64(escrowId)];
}

/** `escrow.reclaim_after_dispute_timeout(escrow_id: u64)` */
export function buildReclaimDisputeArgs(escrowId: number | bigint): xdr.ScVal[] {
  return [scU64(escrowId)];
}

/**
 * `escrow.reclaim_milestone(escrow_id: u64, milestone_index: u32)`
 *
 * Per-milestone reclaim of an overdue milestone, distinct from the two
 * escrow-level refunds above; the index must be `u32` explicitly.
 */
export function buildReclaimMilestoneArgs(
  escrowId: number | bigint,
  milestoneIndex: number,
): xdr.ScVal[] {
  return [scU64(escrowId), scU32(milestoneIndex)];
}

/** `escrow.cancel(escrow_id: u64)` */
export function buildCancelArgs(escrowId: number | bigint): xdr.ScVal[] {
  return [scU64(escrowId)];
}

/** `escrow.open_dispute(escrow_id: u64, initiator: Address)` */
export function buildOpenDisputeArgs(
  escrowId: number | bigint,
  initiator: string,
): xdr.ScVal[] {
  return [scU64(escrowId), scAddress(initiator)];
}

/** `reputation.submit(rater: Address, ratee: Address, escrow_id: u64, score: u32)` */
export function buildReputationSubmitArgs(
  rater: string,
  ratee: string,
  escrowId: number | bigint,
  score: number,
): xdr.ScVal[] {
  return [scAddress(rater), scAddress(ratee), scU64(escrowId), scU32(score)];
}

/** `dispute.raise(escrow_id: u64, escrow_contract: Address, raised_by: Address, reason: String)` */
export function buildRaiseArgs(
  escrowId: number | bigint,
  escrowContract: string,
  raisedBy: string,
  reason: string,
): xdr.ScVal[] {
  return [
    scU64(escrowId),
    scAddress(escrowContract),
    scAddress(raisedBy),
    scString(reason),
  ];
}

/** `dispute.approve(dispute_id: u64, arbitrator: Address, client_share: i128, freelancer_share: i128)` */
export function buildApproveArgs(
  disputeId: number | bigint,
  arbitrator: string,
  clientShareBaseUnits: bigint,
  freelancerShareBaseUnits: bigint,
): xdr.ScVal[] {
  return [
    scU64(disputeId),
    scAddress(arbitrator),
    scI128(requireI128(clientShareBaseUnits, "Client share")),
    scI128(requireI128(freelancerShareBaseUnits, "Freelancer share")),
  ];
}

/** `dispute.arbitrate(dispute_id: u64, client_share: i128, freelancer_share: i128)` */
export function buildArbitrateArgs(
  disputeId: number | bigint,
  clientShareBaseUnits: bigint,
  freelancerShareBaseUnits: bigint,
): xdr.ScVal[] {
  return [
    scU64(disputeId),
    scI128(requireI128(clientShareBaseUnits, "Client share")),
    scI128(requireI128(freelancerShareBaseUnits, "Freelancer share")),
  ];
}

/**
 * `escrow.create(client: Address, freelancer: Address, token: Address, milestones: Vec<Milestone>, expiry: u64)`
 *
 * Milestone amounts must already be bigint base units; any JS number amount is
 * rejected by `milestonesToScVal` to prevent silent precision loss.
 */
export function buildCreateArgs(input: CreateArgsInput): xdr.ScVal[] {
  return [
    scAddress(input.client),
    scAddress(input.freelancer),
    scAddress(input.token),
    milestonesToScVal(input.milestones),
    scU64(input.expiry),
  ];
}

/** `escrow.update_milestones(escrow_id: u64, milestones: Vec<Milestone>)` */
export function buildUpdateMilestonesArgs(input: UpdateMilestonesArgsInput): xdr.ScVal[] {
  return [
    scU64(input.escrowId),
    milestonesToScVal(input.milestones),
  ];
}

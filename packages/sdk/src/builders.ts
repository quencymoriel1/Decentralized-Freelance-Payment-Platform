import type { xdr } from "@stellar/stellar-sdk";
import { scAddress, scI128, scString, scU32, scU64, milestonesToScVal } from "./scval";
import type { CreateArgsInput, UpdateMilestonesArgsInput } from "./types";

const I128_MIN = -(1n << 127n);
const I128_MAX = (1n << 127n) - 1n;
const DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

/**
 * Strictly parse a monetary amount into base units (i128) using the asset's
 * decimal precision. Accepts bigint base units, or decimal strings (never JS
 * numbers, which lose precision above 2^53 and can silently round).
 *
 * Rejects scientific notation, extra fractional digits, and out-of-range i128.
 */
export function parseAmountToBaseUnits(
  amount: bigint | string,
  decimals: number,
): bigint {
  if (typeof amount === "bigint") {
    assertI128(amount);
    return amount;
  }
  if (typeof amount !== "string") {
    throw new Error(
      `Invalid amount: expected decimal string or bigint, got ${typeof amount}`,
    );
  }
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 38) {
    throw new Error(`Invalid asset decimals: ${decimals}`);
  }
  const trimmed = amount.trim();
  if (!DECIMAL_RE.test(trimmed)) {
    throw new Error(
      `Invalid amount "${amount}": must be a plain decimal string (no scientific notation)`,
    );
  }
  const negative = trimmed.startsWith("-");
  const unsigned = negative ? trimmed.slice(1) : trimmed;
  const [whole, frac = ""] = unsigned.split(".");
  if (frac.length > decimals) {
    throw new Error(
      `Invalid amount "${amount}": exceeds ${decimals} decimal places`,
    );
  }
  const paddedFrac = frac.padEnd(decimals, "0");
  const base = BigInt(whole + paddedFrac);
  const result = negative ? -base : base;
  assertI128(result);
  return result;
}

function assertI128(value: bigint): void {
  if (value < I128_MIN || value > I128_MAX) {
    throw new Error(`Amount ${value.toString()} exceeds i128 bounds`);
  }
}

function toBaseUnits(amount: bigint | string, decimals: number): bigint {
  return parseAmountToBaseUnits(amount, decimals);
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

/** `escrow.release_partial(escrow_id: u64, milestone_index: u32, amount: i128)` */
export function buildReleasePartialArgs(
  escrowId: number | bigint,
  milestoneIndex: number,
  amount: bigint | string,
  decimals = 7,
): xdr.ScVal[] {
  return [
    scU64(escrowId),
    scU32(milestoneIndex),
    scI128(toBaseUnits(amount, decimals)),
  ];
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
  clientShareBaseUnits: bigint | string,
  freelancerShareBaseUnits: bigint | string,
  decimals = 7,
): xdr.ScVal[] {
  return [
    scU64(disputeId),
    scAddress(arbitrator),
    scI128(toBaseUnits(clientShareBaseUnits, decimals)),
    scI128(toBaseUnits(freelancerShareBaseUnits, decimals)),
  ];
}

/** `dispute.arbitrate(dispute_id: u64, client_share: i128, freelancer_share: i128)` */
export function buildArbitrateArgs(
  disputeId: number | bigint,
  clientShareBaseUnits: bigint | string,
  freelancerShareBaseUnits: bigint | string,
  decimals = 7,
): xdr.ScVal[] {
  return [
    scU64(disputeId),
    scI128(toBaseUnits(clientShareBaseUnits, decimals)),
    scI128(toBaseUnits(freelancerShareBaseUnits, decimals)),
  ];
}

/** `escrow.create(client: Address, freelancer: Address, token: Address, milestones: Vec<Milestone>, expiry: u64)` */
export function buildCreateArgs(input: CreateArgsInput): xdr.ScVal[] {
  const decimals = input.decimals ?? 7;
  const milestones = input.milestones.map((m) => ({
    ...m,
    amount: toBaseUnits(m.amount as bigint | string, decimals),
  }));
  return [
    scAddress(input.client),
    scAddress(input.freelancer),
    scAddress(input.token),
    milestonesToScVal(milestones),
    scU64(input.expiry),
  ];
}

/** `escrow.update_milestones(escrow_id: u64, milestones: Vec<Milestone>)` */
export function buildUpdateMilestonesArgs(input: UpdateMilestonesArgsInput): xdr.ScVal[] {
  const decimals = input.decimals ?? 7;
  const milestones = input.milestones.map((m) => ({
    ...m,
    amount: toBaseUnits(m.amount as bigint | string, decimals),
  }));
  return [
    scU64(input.escrowId),
    milestonesToScVal(milestones),
  ];
}

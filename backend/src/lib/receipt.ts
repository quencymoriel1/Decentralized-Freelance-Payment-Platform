/**
 * receipt.ts
 *
 * Assembles the per-escrow receipt issue #77 asks for: what was agreed, what was
 * released, and the transaction behind each step.
 *
 * Kept pure — plain row-shaped inputs and an injected clock, no Prisma or
 * `new Date()` of its own — so the totals and the shaping are unit-testable
 * without a database (see `__tests__/receipt.test.ts`).
 *
 * Money is summed in the asset's integer base units and rendered once, never as
 * JavaScript floats (see `sumAmounts` in lib/assets.ts): a receipt is the
 * artifact a client keeps for their records, so `0.1 + 0.2` must not appear on
 * it.
 */

import { formatAmount, formatBaseUnitsForAsset, getAsset, toBaseUnits } from "./assets";

/** A milestone as the receipt needs it (Prisma's row satisfies this). */
export interface ReceiptMilestone {
  index: number;
  description: string | null;
  amount: unknown;
  status: string;
  deadline: Date | null;
  releasedAt: Date | null;
  /** Amount released so far for partial releases (issue #171). */
  releasedAmount: unknown;
  /** Partial release preserved across an arbitrated resolution (#502). */
  preResolutionReleasedAmount?: unknown | null;
}

/** A dispute as the receipt needs it. */
export interface ReceiptDispute {
  id?: string;
  onChainId?: bigint | number | string | null;
  status?: string;
  freelancerShare: unknown | null;
  clientShare: unknown | null;
  /** Exact base-unit shares from the resolution event (#502). */
  clientShareBaseUnits?: bigint | number | string | null;
  freelancerShareBaseUnits?: bigint | number | string | null;
  priorReleasedBaseUnits?: bigint | number | string | null;
  resolutionLedger?: number | null;
  resolutionTxHash?: string | null;
  resolutionEventId?: string | null;
  resolvedAt?: Date | null;
}

/** The off-chain job behind an escrow, as the receipt needs it. */
export interface ReceiptJob {
  id: string;
  title: string;
  description: string;
  status: string;
  asset: string;
  totalAmount: unknown;
  createdAt: Date;
  expiresAt: Date | null;
  client: { stellarAddress: string; displayName: string | null } | null;
  freelancer: { stellarAddress: string; displayName: string | null } | null;
  milestones: ReceiptMilestone[];
  disputes?: ReceiptDispute[] | null;
}

/** An indexed contract event, as the receipt needs it (amount in base units). */
export interface ReceiptEvent {
  id: string;
  action: string;
  amount: unknown;
  txHash: string | null;
  ledger: number;
  createdAt: Date;
}

export interface EscrowReceipt {
  escrowId: string;
  generatedAt: string;
  job: {
    id: string;
    title: string;
    description: string;
    status: string;
    asset: string;
    totalAmount: string;
    createdAt: string;
    expiresAt: string | null;
    client: { stellarAddress: string; displayName: string | null } | null;
    freelancer: { stellarAddress: string; displayName: string | null } | null;
  };
  milestones: Array<{
    index: number;
    description: string | null;
    amount: string;
    status: string;
    deadline: string | null;
    releasedAt: string | null;
    preResolutionReleasedAmount?: string;
  }>;
  events: Array<{
    id: string;
    action: string;
    amount: string | null;
    txHash: string | null;
    ledger: number;
    createdAt: string;
  }>;
  totals: {
    /** Amount released to the freelancer (including prior partial releases). */
    released: string;
    /** Amount reclaimed/refunded to the client (reclaimed milestones + dispute client share). */
    reclaimed: string;
    /** What is still held by the escrow. */
    outstanding: string;
  };
  /** Exact dispute distribution details, present only when the escrow was disputed (#502). */
  dispute?: {
    id?: string;
    onChainId?: string;
    status?: string;
    clientShare: string;
    freelancerShare: string;
    priorReleased: string;
    clientShareBaseUnits: string;
    freelancerShareBaseUnits: string;
    priorReleasedBaseUnits: string;
    resolutionLedger?: number | null;
    resolutionTxHash?: string | null;
    resolutionEventId?: string | null;
    resolvedAt?: string | null;
  };
}

/** Decimal places for the job's asset, falling back to 7 for an unknown SAC. */
function decimalsFor(asset: string): number {
  try {
    return getAsset(asset).decimals;
  } catch {
    return 7;
  }
}

/** A whole-unit amount normalized through base units, e.g. `2.50` → `2.5`. */
function normalizeAmount(amount: unknown, decimals: number): string {
  return formatAmount(toBaseUnits(String(amount), decimals), decimals);
}

/**
 * Build the receipt for one escrow from its off-chain job and its indexed
 * events. Events are returned oldest-first, which is the order a receipt reads
 * in.
 *
 * Released amount calculation (issue #171):
 * - If a milestone has `releasedAmount` set, use that (tracks partial releases)
 * - Otherwise, if status is `RELEASED`, use the full `amount`
 * - Otherwise, use 0
 *
 * Dispute resolution: If the job completed via dispute with a resolved share,
 * the freelancer received their portion and the client was refunded the rest.
 * The receipt reflects the amounts actually paid out, accounting for this split.
 */
export function buildEscrowReceipt(
  escrowId: bigint | number | string,
  job: ReceiptJob,
  events: ReceiptEvent[],
  generatedAt: Date = new Date(),
): EscrowReceipt {
  const decimals = decimalsFor(job.asset);

  // Calculate released amount accounting for partial releases and dispute
  // resolution. Reclaimed milestones are refunded to the client and must never
  // be reported as freelancer released earnings.
  let releasedBase = 0n;
  let reclaimedBase = 0n;
  for (const milestone of job.milestones) {
    const status = String(milestone.status ?? "").toUpperCase();
    if (status === "RECLAIMED" || status === "REFUNDED") {
      reclaimedBase += toBaseUnits(String(milestone.amount), decimals);
      continue;
    }
    // Use releasedAmount if available, otherwise check status for full release
    const releasedAmountStr = milestone.releasedAmount
      ? String(milestone.releasedAmount)
      : status === "RELEASED"
        ? String(milestone.amount)
        : "0";
    releasedBase += toBaseUnits(releasedAmountStr, decimals);
  }

  const totalBase = toBaseUnits(String(job.totalAmount), decimals);

  // If the escrow was resolved by a panel, the contract distributes the exact
  // base-unit shares from the resolution event on top of any partial releases
  // already paid to the freelancer (#502). Do NOT treat the share as a
  // percentage: it is an absolute amount.
  const dispute = job.disputes?.find((d) => d.status === undefined || d.status === "RESOLVED") ?? job.disputes?.[0];
  let disputeDetail: EscrowReceipt["dispute"] | undefined;
  let outstandingBase = totalBase > releasedBase ? totalBase - releasedBase : 0n;

  if (dispute) {
    const parseBase = (value: unknown, fallbackWhole: unknown): bigint | null => {
      if (value !== null && value !== undefined && value !== "") {
        try {
          return BigInt(String(value));
        } catch {
          // fall through to whole-unit conversion
        }
      }
      if (fallbackWhole !== null && fallbackWhole !== undefined && fallbackWhole !== "") {
        return toBaseUnits(String(fallbackWhole), decimals);
      }
      return null;
    };

    const clientShareBase = parseBase(dispute.clientShareBaseUnits, dispute.clientShare);
    const freelancerShareBase = parseBase(dispute.freelancerShareBaseUnits, dispute.freelancerShare);

    if (clientShareBase !== null || freelancerShareBase !== null) {
      const clientBaseExact = clientShareBase ?? 0n;
      const freelancerBaseExact = freelancerShareBase ?? 0n;

      let priorBase: bigint;
      if (dispute.priorReleasedBaseUnits !== null && dispute.priorReleasedBaseUnits !== undefined) {
        try {
          priorBase = BigInt(String(dispute.priorReleasedBaseUnits));
        } catch {
          priorBase = 0n;
        }
      } else {
        let milestonePrior = 0n;
        let hasPriorField = false;
        for (const milestone of job.milestones) {
          if (
            milestone.preResolutionReleasedAmount !== null &&
            milestone.preResolutionReleasedAmount !== undefined
          ) {
            hasPriorField = true;
            milestonePrior += toBaseUnits(String(milestone.preResolutionReleasedAmount), decimals);
          }
        }
        if (hasPriorField) {
          priorBase = milestonePrior;
        } else {
          const distributed = clientBaseExact + freelancerBaseExact;
          priorBase = totalBase > distributed ? totalBase - distributed : 0n;
        }
      }

      // What the freelancer actually received: prior partial releases + the
      // resolution's freelancer share. The client share is reclaimed/refunded.
      releasedBase = priorBase + freelancerBaseExact;
      reclaimedBase += clientBaseExact;
      const distributedTotal = priorBase + clientBaseExact + freelancerBaseExact;
      outstandingBase = totalBase > distributedTotal ? totalBase - distributedTotal : 0n;

      disputeDetail = {
        ...(dispute.id ? { id: dispute.id } : {}),
        ...(dispute.onChainId !== null && dispute.onChainId !== undefined
          ? { onChainId: String(dispute.onChainId) }
          : {}),
        ...(dispute.status ? { status: dispute.status } : {}),
        clientShare: formatAmount(clientBaseExact, decimals),
        freelancerShare: formatAmount(freelancerBaseExact, decimals),
        priorReleased: formatAmount(priorBase, decimals),
        clientShareBaseUnits: clientBaseExact.toString(),
        freelancerShareBaseUnits: freelancerBaseExact.toString(),
        priorReleasedBaseUnits: priorBase.toString(),
        resolutionLedger: dispute.resolutionLedger ?? null,
        resolutionTxHash: dispute.resolutionTxHash ?? null,
        resolutionEventId: dispute.resolutionEventId ?? null,
        resolvedAt: dispute.resolvedAt ? dispute.resolvedAt.toISOString() : null,
      };
    }
  }

  return {
    escrowId: String(escrowId),
    generatedAt: generatedAt.toISOString(),
    job: {
      id: job.id,
      title: job.title,
      description: job.description,
      status: job.status,
      asset: job.asset,
      totalAmount: formatAmount(totalBase, decimals),
      createdAt: job.createdAt.toISOString(),
      expiresAt: job.expiresAt ? job.expiresAt.toISOString() : null,
      client: job.client,
      freelancer: job.freelancer,
    },
    milestones: job.milestones.map((milestone) => ({
      index: milestone.index,
      description: milestone.description,
      amount: normalizeAmount(milestone.amount, decimals),
      status: milestone.status,
      deadline: milestone.deadline ? milestone.deadline.toISOString() : null,
      releasedAt: milestone.releasedAt ? milestone.releasedAt.toISOString() : null,
      ...(milestone.preResolutionReleasedAmount !== null &&
      milestone.preResolutionReleasedAmount !== undefined
        ? {
            preResolutionReleasedAmount: normalizeAmount(
              milestone.preResolutionReleasedAmount,
              decimals,
            ),
          }
        : {}),
    })),
    events: [...events]
      .sort((a, b) => a.ledger - b.ledger)
      .map((event) => ({
        id: event.id,
        action: event.action,
        amount:
          event.amount === null || event.amount === undefined
            ? null
            : formatBaseUnitsForAsset(String(event.amount), job.asset),
        txHash: event.txHash,
        ledger: event.ledger,
        createdAt: event.createdAt.toISOString(),
      })),
    totals: {
      released: formatAmount(releasedBase, decimals),
      reclaimed: formatAmount(reclaimedBase, decimals),
      outstanding: formatAmount(outstandingBase, decimals),
    },
    ...(disputeDetail ? { dispute: disputeDetail } : {}),
  };
}

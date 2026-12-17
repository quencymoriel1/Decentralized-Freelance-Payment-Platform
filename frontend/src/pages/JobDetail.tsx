/**
 * JobDetail.tsx
 *
 * Shows milestone progress for a single escrow job.
 * The client can release milestones or open a dispute; either participant can
 * rate the counterparty once the job is Completed. State is refreshed by polling
 * every 5s (Stellar finality).
 *
 * Contributor Notes:
 * - The route param is the *on-chain escrow id*, while `POST /api/reputation`
 *   keys its row on the off-chain job id. `findJobIdByEscrow` bridges the two,
 *   and only when the optional comment needs to be stored — the contract itself
 *   keeps no comment.
 * - The rating is written straight to `reputation.submit` (see
 *   `useEscrow.submitRating`) so the argument types are correct and the tx hash
 *   is available for the explorer link. The indexer mirrors the resulting
 *   `rated` event into the database, converging with any row the API created.
 * - While `Disputed`, the page shows the on-chain `dispute_deadline` and, for the
 *   client only, enables `reclaim_after_dispute_timeout` once that deadline has
 *   passed — the escape hatch for a panel that never rules (docs/DISPUTES.md).
 * - Opening a dispute takes a reason and runs two contract calls (see
 *   `useEscrow.openDispute`): the escrow is frozen, then `dispute.raise` mints
 *   the dispute the panel rules on. The id it returns is recorded against the
 *   off-chain row, which is where the reason is kept for the panel to read.
 * - Each unreleased milestone shows its deadline and whether it has passed, so
 *   the reminder is visible where the work is released, not only on the
 *   Dashboard panel (issue #74). Once it has passed, the client can reclaim just
 *   that milestone's unreleased remainder (`reclaim_milestone`, issue #402) —
 *   behind a confirmation, because the refund is irreversible.
 * - An unfunded `Created` escrow can be cancelled on-chain by its client
 *   (`escrow.cancel`, issue #402). That is a different action from the off-chain
 *   `POST /api/jobs/:id/cancel` the Dashboard uses for a draft job.
 * - Reading is public (issue #108): the escrow view is simulated from the
 *   read-only source, so a shared /jobs/:id link renders with no wallet
 *   connected — only release/dispute/reclaim/rate need one. A read failure is
 *   reported as "not found" or "unavailable" rather than blaming the id.
 */

import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import Layout from "../components/Layout";
import StatusBadge from "../components/StatusBadge";
import AddressField from "../components/AddressField";
import FiatEstimate from "../components/FiatEstimate";
import JobDetailSkeleton from "../components/JobDetailSkeleton";
import Conversation from "../components/Conversation";
import DisputeEvidence from "../components/DisputeEvidence";
import ConfirmModal from "../components/ConfirmModal";
import { TransactionLink } from "../components/TransactionLink";
import { useEscrow, type EscrowView, type DisputeContractData } from "../hooks/useEscrow";
import { useWallet } from "../hooks/wallet-context";
import { explorerContractUrl } from "../lib/stellar";
import { shortAddress } from "../lib/address";
import { assetForContractId, formatAmount, fromBaseUnits, toBaseUnits } from "../lib/assets";
import {
  asReadError,
  describeReadFailure,
  ContractReadError,
} from "../lib/errors";
import {
  authenticate,
  createDispute,
  fetchDisputeApprovals,
  fetchDisputeEconomics,
  fetchJobByEscrow,
  fetchJob,
  linkDisputeId,
  requestDisputeResolve,
  submitRating as recordRating,
  uploadJobMilestoneDeliverable,
  type DeliverableApi,
  type DisputeApprovalsApi,
  type DisputeEconomicsApi,
  type JobApi,
} from "../lib/api";
import { formatDeadline, formatRemaining, secondsUntil } from "../lib/time";
import { parseEscrowId, parseOnChainDisputeId } from "../lib/escrowId";
import {
  DEFAULT_RECOVERY_TTL_MS,
  RECOVERY_SCHEMA_VERSION,
  clearPendingDispute,
  readDisputeResolution,
  readPendingDispute,
  saveDisputeResolution,
  savePendingDispute,
  type PendingDisputeRecord,
} from "../lib/recovery";

const POLL_MS = 5_000;
const MAX_POLL_MS = 60_000;

/** `ReputationError::AlreadyRated` (contracts/reputation/src/lib.rs). */
const ALREADY_RATED = 5;

/**
 * Same floor the API enforces (`raiseSchema`): a reason the panel cannot read is
 * not a reason, and the two limits must not drift.
 */
const MIN_REASON = 10;

const SCORES = [1, 2, 3, 4, 5];

/**
 * JobDetail is keyed by the on-chain escrow id; the reputation API keys a rating
 * on the off-chain job id, so resolve one to the other directly via by-escrow API (issue #173, #252).
 */
async function findJobIdByEscrow(escrowId: bigint): Promise<string | null> {
  try {
    const job = await fetchJobByEscrow(escrowId);
    return job?.id ?? null;
  } catch {
    return null;
  }
}

export default function JobDetail() {
  const { id } = useParams<{ id: string }>();
  const {
    getEscrow,
    releaseMilestone,
    releasePartial,
    openDispute,
    raiseDispute,
    approveDisputeSplit,
    resolveDispute,
    reclaimDisputed,
    reclaimExpired,
    reclaimMilestone,
    cancelEscrow,
    submitRating,
    getDisputeDeadline,
    getArbitrators,
    getDisputeThreshold,
    getPanelVersion,
    getDisputeRecord,
    isPending,
    hasPendingWrite,
    error,
    lastFailure,
  } = useEscrow();
  const { publicKey, connect, signMessage } = useWallet();
  const [escrow, setEscrow] = useState<EscrowView | null>(null);
  // A failed read, kept typed so the page can tell a dead link from a dead
  // network instead of showing "is the id correct?" for both.
  const [readFailure, setReadFailure] = useState<ContractReadError | null>(null);
  const [lastHash, setLastHash] = useState<string | null>(null);
  // The conversation is scoped to the off-chain job id while this page is keyed
  // by the on-chain escrow id, so the two are bridged once (below) for the
  // participating wallet rather than on every 5s escrow poll.
  const [jobId, setJobId] = useState<string | null>(null);
  const [jobLookupDone, setJobLookupDone] = useState(false);
  // Dispute timelock: the deadline read from the contract (unix seconds) plus a
  // 1s clock so the remaining time ticks without re-reading the chain each tick.
  const [disputeDeadline, setDisputeDeadline] = useState<bigint | null>(null);
  // Null means "not successfully read yet" — never fabricated defaults (#518).
  const [panelArbitrators, setPanelArbitrators] = useState<string[] | null>(null);
  const [disputeThreshold, setDisputeThreshold] = useState<number | null>(null);
  const [panelVersion, setPanelVersion] = useState<number | null>(null);
  const [panelLoading, setPanelLoading] = useState(false);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [approvalsData, setApprovalsData] = useState<DisputeApprovalsApi | null>(null);
  const [approvalsLoading, setApprovalsLoading] = useState(false);
  const [approvalsError, setApprovalsError] = useState<string | null>(null);
  const [approvalsReloadKey, setApprovalsReloadKey] = useState(0);
  const [economics, setEconomics] = useState<DisputeEconomicsApi | null>(null);
  const [economicsError, setEconomicsError] = useState<string | null>(null);
  const [economicsReloadKey, setEconomicsReloadKey] = useState(0);
  const [disputeRecord, setDisputeRecord] = useState<DisputeContractData | null>(null);
  const [splitClientPercent, setSplitClientPercent] = useState<number>(50);
  const [splitSuccessNote, setSplitSuccessNote] = useState<string | null>(null);
  const [splitError, setSplitError] = useState<string | null>(null);
  const [resolveError, setResolveError] = useState<string | null>(null);
  const [resolveNote, setResolveNote] = useState<string | null>(null);
  const [pendingDispute, setPendingDispute] = useState<PendingDisputeRecord | null>(null);
  const [isResumingDispute, setIsResumingDispute] = useState(false);
  const [disputeRecoveryError, setDisputeRecoveryError] = useState<string | null>(null);
  const [syncOnChainId, setSyncOnChainId] = useState("");
  const [syncError, setSyncError] = useState<string | null>(null);
  const [isSyncingDispute, setIsSyncingDispute] = useState(false);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));

  const [score, setScore] = useState(0);
  const [comment, setComment] = useState("");
  const [rated, setRated] = useState(false);
  // Latched: the contract rejected the rating because this wallet already rated.
  const [alreadyRated, setAlreadyRated] = useState(false);
  const [commentNote, setCommentNote] = useState<string | null>(null);
  // The dispute reason is what the panel rules on and is not recoverable if it
  // is dropped, so it is validated before any transaction is built.
  const [reason, setReason] = useState("");
  const [disputeNote, setDisputeNote] = useState<string | null>(null);

  // Deliverable attachments state (issue #65)
  const [offChainJobId, setOffChainJobId] = useState<string | null>(null);
  const [deliverables, setDeliverables] = useState<Record<number, DeliverableApi[]>>({});
  const [attachingMilestoneIndex, setAttachingMilestoneIndex] = useState<number | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [deliverableDesc, setDeliverableDesc] = useState("");
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadSuccess, setUploadSuccess] = useState<string | null>(null);
  // Cache for the off-chain job ID resolved from escrow ID to avoid redundant scans
  const [cachedJobId, setCachedJobId] = useState<string | null>(null);
  const [offChainJob, setOffChainJob] = useState<JobApi | null>(null);
  // Reclaim confirmation modal state (issue #259)
  const [confirmReclaimType, setConfirmReclaimType] = useState<"disputed" | "expired" | null>(null);
  // Per-milestone reclaim (issue #402): the index awaiting confirmation.
  const [confirmMilestoneReclaim, setConfirmMilestoneReclaim] = useState<number | null>(null);
  // Unfunded-escrow cancellation (issue #402).
  const [confirmCancel, setConfirmCancel] = useState(false);

  // Partial milestone release state (issue #256)
  const [partialMilestoneIndex, setPartialMilestoneIndex] = useState<number | null>(null);
  const [partialAmount, setPartialAmount] = useState<string>("");
  const [partialError, setPartialError] = useState<string | null>(null);

  const escrowId = id ? parseEscrowId(id) : null;

  const loadJobDeliverables = useCallback(async (jobIdToLoad: string) => {
    try {
      const job = await fetchJob(jobIdToLoad);
      if (job) {
        setOffChainJob(job);
      }
      if (job?.milestones) {
        const map: Record<number, DeliverableApi[]> = {};
        for (const m of job.milestones) {
          if (m.deliverables && m.index !== undefined) {
            map[m.index] = m.deliverables;
          }
        }
        setDeliverables(map);
      }
    } catch {
      // Job might not have off-chain record
    }
  }, []);

  const refresh = useCallback(async (): Promise<boolean> => {
    if (escrowId === null) return true;
    // Don't let a background poll clobber state with a read that raced a write.
    if (hasPendingWrite()) return true;
    try {
      const data = await getEscrow(escrowId);
      setEscrow(data);
      setReadFailure(null);
      let ok = true;
      // The deadline is immutable once set, but re-reading it on the poll keeps
      // the action available even if the first read raced the dispute opening.
      if (data.status === "Disputed") {
        try {
          setDisputeDeadline(await getDisputeDeadline(escrowId));
        } catch {
          // Leave the last known deadline: a failed deadline read must not
          // replace the escrow the visitor is looking at.
        }
        setPanelLoading(true);
        try {
          const [panel, thresh, version] = await Promise.all([
            getArbitrators(),
            getDisputeThreshold(),
            getPanelVersion(),
          ]);
          setPanelArbitrators(panel);
          setDisputeThreshold(thresh);
          setPanelVersion(version);
          setPanelError(null);
        } catch (e) {
          // #518: a failed panel/threshold read is not an empty panel or a
          // threshold of 1. Clear previous values so no vote actions render.
          const readErr = asReadError(e);
          setPanelArbitrators(null);
          setDisputeThreshold(null);
          setPanelVersion(null);
          setPanelError(
            `${describeReadFailure(readErr.kind, "arbitrator panel")}${
              readErr.kind === "unknown" ? ` (${readErr.message})` : ""
            }`,
          );
          ok = false;
        } finally {
          setPanelLoading(false);
        }
      } else {
        setDisputeDeadline(null);
        setPanelArbitrators(null);
        setDisputeThreshold(null);
        setPanelVersion(null);
        setPanelError(null);
        setDisputeRecord(null);
      }

      return ok;
    } catch (e) {
      // Keep the last good view: one failed poll must not blank the page.
      setReadFailure(asReadError(e));
      return false;
    }
  }, [
    escrowId,
    getEscrow,
    getDisputeDeadline,
    getArbitrators,
    getDisputeThreshold,
    getPanelVersion,
    hasPendingWrite,
  ]);

  // Load off-chain job data once so evidence, approvals and deliverables can
  // scope to it; this is separate from the escrow poll so the poll callback
  // stays stable (and does not restart every time the job id resolves).
  useEffect(() => {
    if (escrowId === null || offChainJob) return;
    let cancelled = false;
    void fetchJobByEscrow(escrowId)
      .then((job) => {
        if (cancelled || !job?.id) return;
        setCachedJobId(job.id);
        setOffChainJobId(job.id);
        setOffChainJob(job);
        void loadJobDeliverables(job.id);
      })
      .catch(() => {
        // Job might not have an off-chain record yet.
      });
    return () => {
      cancelled = true;
    };
  }, [escrowId, offChainJob, loadJobDeliverables]);

  // Poll with exponential backoff after failures (#518), resetting to POLL_MS
  // on success; cleanup cancels the pending timer and any in-flight follow-up.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = POLL_MS;
    const tick = async () => {
      const ok = await refresh();
      if (cancelled) return;
      delay = ok ? POLL_MS : Math.min(delay * 2, MAX_POLL_MS);
      timer = setTimeout(() => void tick(), delay);
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [refresh]);

  // Load persisted approval audit records for the dispute (#519).
  useEffect(() => {
    if (escrow?.status !== "Disputed") return;
    const offChainDisputeId = offChainJob?.disputes?.[0]?.id;
    if (!offChainDisputeId) return;
    let cancelled = false;
    setApprovalsLoading(true);
    setApprovalsError(null);
    void fetchDisputeApprovals(offChainDisputeId)
      .then((data) => {
        if (!cancelled) setApprovalsData(data);
      })
      .catch((err) => {
        if (cancelled) return;
        setApprovalsData(null);
        setApprovalsError(
          err instanceof Error ? err.message : "Could not load dispute approvals",
        );
      })
      .finally(() => {
        if (!cancelled) setApprovalsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [escrow?.status, offChainJob?.disputes, approvalsReloadKey]);

  // Read configured anti-griefing bond/limit for the open-dispute form (#520).
  useEffect(() => {
    let cancelled = false;
    setEconomicsError(null);
    void fetchDisputeEconomics()
      .then((data) => {
        if (!cancelled) setEconomics(data);
      })
      .catch((err) => {
        if (cancelled) return;
        setEconomics(null);
        setEconomicsError(
          err instanceof Error ? err.message : "Could not load dispute terms",
        );
      });
    return () => {
      cancelled = true;
    };
  }, [economicsReloadKey]);

  // Resolve the escrow id to the off-chain job id the messages API scopes to.
  // Nothing is fetched until a wallet is connected: both endpoints require it.
  useEffect(() => {
    if (escrowId === null || !publicKey) {
      setJobId(null);
      setJobLookupDone(false);
      return;
    }
    // Use cached job ID if available to avoid redundant job list scans
    if (cachedJobId) {
      setJobId(cachedJobId);
      setJobLookupDone(true);
      return;
    }
    let cancelled = false;
    setJobLookupDone(false);
    void findJobIdByEscrow(escrowId)
      .then((id) => {
        if (cancelled) return;
        setCachedJobId(id);
        setJobId(id);
        setJobLookupDone(true);
      })
      .catch(() => {
        if (cancelled) return;
        setJobId(null);
        setJobLookupDone(true);
      });
    return () => {
      cancelled = true;
    };
  }, [escrowId, publicKey, cachedJobId]);

  // Tick the countdown while a dispute is live, so "refundable in 2d 3h" is
  // accurate to the second between the 5s escrow polls.
  useEffect(() => {
    if (escrow?.status !== "Disputed") return;
    setNow(Math.floor(Date.now() / 1000));
    const timer = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1_000);
    return () => clearInterval(timer);
  }, [escrow?.status]);

  // Dispute ids and escrow ids are independent counters (#511). Only query
  // the dispute contract when the off-chain row carries a valid, confirmed
  // on-chain dispute id — never fall back to the escrow id. `0` is valid.
  const disputeSummary = offChainJob?.disputes?.[0] ?? null;
  const confirmedOnChainDisputeId = parseOnChainDisputeId(disputeSummary?.onChainId);

  useEffect(() => {
    if (escrow?.status !== "Disputed") {
      setDisputeRecord(null);
      return;
    }
    if (confirmedOnChainDisputeId === null) {
      setDisputeRecord(null);
      return;
    }
    let cancelled = false;
    void getDisputeRecord(confirmedOnChainDisputeId)
      .then((rec) => {
        if (!cancelled && rec) setDisputeRecord(rec);
      })
      .catch(() => {
        if (!cancelled) setDisputeRecord(null);
      });
    return () => {
      cancelled = true;
    };
  }, [escrow?.status, confirmedOnChainDisputeId, getDisputeRecord]);

  // Wallet-scoped, expirable pending dispute recovery (#509).
  useEffect(() => {
    if (escrowId === null) {
      setPendingDispute(null);
      return;
    }
    const record = readPendingDispute(publicKey);
    setPendingDispute(record && record.escrowId === escrowId.toString() ? record : null);
  }, [publicKey, escrowId]);

  // The 5s poll resets `lastFailure` on every read, so latch the rejection
  // instead of reading the hook's state directly.
  useEffect(() => {
    if (lastFailure?.kind === "rate" && lastFailure.code === ALREADY_RATED) {
      setAlreadyRated(true);
    }
  }, [lastFailure]);

  // What a failed read tells the visitor: a dead link and an unreachable
  // network are different problems with different next steps.
  const loadError = readFailure
    ? `${describeReadFailure(readFailure.kind, `job #${id}`)}${
        readFailure.kind === "unknown" ? ` (${readFailure.message})` : ""
      }`
    : null;

  if (escrowId === null) {
    return (
      <Layout>
        <p role="alert">
          Invalid job id{id ? ` "${id}"` : ""}.{" "}
          Escrow ids must be non-negative integers.
        </p>
        <p>
          <Link to="/">← Back to Dashboard</Link>
        </p>
      </Layout>
    );
  }

  // Read at render time rather than from the ticking `now` state above: that
  // clock only runs while a dispute is live, and a milestone deadline matters in
  // every state. The 5s escrow poll re-renders often enough to keep it honest.
  const milestoneNow = Math.floor(Date.now() / 1000);

  // Show amounts in the escrow's asset (fall back to raw token units if the
  // SAC is not in the registry).
  const asset = escrow ? assetForContractId(escrow.token) : null;
  const decimals = asset?.decimals ?? 7;
  const symbol = asset?.symbol ?? "tokens";
  const unreleasedAmount =
    escrow?.milestones.reduce((acc, m) => acc + (m.amount - m.released_amount), 0n) ?? 0n;
  // Terminal escrow refunds (expiry / dispute timeout) settle every milestone
  // on-chain; the escrow status is the authoritative signal for that, so no
  // milestone may be presented as payable or reclaimable afterwards.
  const isRefunded = escrow?.status === "Refunded";

  const isClient = publicKey !== null && escrow?.client === publicKey;
  const isFreelancer = publicKey !== null && escrow?.freelancer === publicKey;
  const isParticipant = isClient || isFreelancer;
  const isCreated = escrow?.status === "Created";
  const isActive = escrow?.status === "Active";
  const isCompleted = escrow?.status === "Completed";
  /** The address the connected participant would rate. */
  const counterparty = escrow ? (isClient ? escrow.freelancer : escrow.client) : null;
  const canRate = isParticipant && isCompleted && counterparty !== null;
  const showRatingForm = canRate && !rated && !alreadyRated;
  const ratingDone = canRate && (rated || alreadyRated);
  const isDisputed = escrow?.status === "Disputed";
  // The contract requires `ledger.timestamp() > deadline`, so equality is not enough.
  const deadlinePassed = disputeDeadline !== null && BigInt(now) > disputeDeadline;

  // Dispute action state always keys off the confirmed on-chain dispute id,
  // never the escrow id (issue #511).
  const isPanelArbitrator =
    publicKey !== null && panelArbitrators !== null && panelArbitrators.includes(publicKey);
  const approvePending =
    confirmedOnChainDisputeId !== null &&
    isPending("dispute", confirmedOnChainDisputeId.toString());
  const resolvePending =
    confirmedOnChainDisputeId !== null &&
    isPending("resolve", confirmedOnChainDisputeId.toString());
  const savedResolution = publicKey ? readDisputeResolution(publicKey) : null;
  const matchingSavedResolution =
    savedResolution &&
    confirmedOnChainDisputeId !== null &&
    savedResolution.onChainDisputeId === confirmedOnChainDisputeId.toString()
      ? savedResolution
      : null;
  let resolveDisabledReason: string | null = null;
  if (!isPanelArbitrator) {
    resolveDisabledReason = "Only an arbitrator panel member can finalize this dispute.";
  } else if (confirmedOnChainDisputeId === null) {
    resolveDisabledReason = "The dispute is not linked to a confirmed on-chain dispute ID yet.";
  } else if (!disputeRecord) {
    resolveDisabledReason = "Waiting for the on-chain dispute state to load.";
  } else if (disputeRecord.status === "Resolved") {
    resolveDisabledReason = "This dispute is already resolved.";
  } else if (disputeRecord.status !== "UnderReview") {
    resolveDisabledReason =
      "At least one panel approval is required before the dispute can be finalized.";
  } else if (resolvePending) {
    resolveDisabledReason = "Finalization is already in progress.";
  }
  const resolveDisabled = resolveDisabledReason !== null;

  /** Store the optional comment off-chain; the rating itself is already on-chain. */
  async function saveComment(text: string, ratee: string) {
    if (escrowId === null || !publicKey) return;
    try {
      // Use cached job ID if available; otherwise resolve it
      let jobIdToUse = cachedJobId;
      if (!jobIdToUse) {
        jobIdToUse = await findJobIdByEscrow(escrowId);
        if (jobIdToUse) setCachedJobId(jobIdToUse);
      }
      if (!jobIdToUse) {
        setCommentNote(
          "Rating submitted. The comment was not saved — this job has no off-chain record.",
        );
        return;
      }
      const token = await authenticate(publicKey, signMessage);
      await recordRating({ jobId: jobIdToUse, rateeAddress: ratee, score, comment: text }, token);
    } catch (err) {
      setCommentNote(
        `Rating submitted, but the comment was not saved: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  async function handleRate(e: React.FormEvent) {
    e.preventDefault();
    if (escrowId === null || !counterparty || score < 1) return;
    setCommentNote(null);
    const res = await submitRating(escrowId, counterparty, score);
    if (!res) return; // the hook surfaced a friendly error
    setLastHash(res.hash);
    setRated(true);
    const text = comment.trim();
    if (text) void saveComment(text, counterparty);
  }

  function persistPendingDispute(record: PendingDisputeRecord): PendingDisputeRecord {
    savePendingDispute(record);
    setPendingDispute(record);
    return record;
  }

  /**
   * Freeze the escrow, raise the dispute, then record it off-chain (#509).
   *
   * The contract calls are `open_dispute` then `raise` (see
   * `useEscrow.openDispute`). Progress is persisted after each confirmed
   * transaction: a failure at `raise` can resume with `raiseDispute` without
   * freezing again, and a failure saving/linking the off-chain row resumes
   * without creating a duplicate dispute.
   */
  async function handleOpenDispute(e: React.FormEvent) {
    e.preventDefault();
    if (escrowId === null || !publicKey) return;
    const text = reason.trim();
    if (text.length < MIN_REASON) return;
    if (pendingDispute) {
      setDisputeRecoveryError("Resume the pending dispute setup before opening another dispute.");
      return;
    }
    setDisputeNote(null);
    setDisputeRecoveryError(null);

    let jobIdToUse = cachedJobId;
    if (!jobIdToUse) {
      jobIdToUse = await findJobIdByEscrow(escrowId);
      if (jobIdToUse) setCachedJobId(jobIdToUse);
    }

    const now = Date.now();
    let recovery: PendingDisputeRecord = {
      version: RECOVERY_SCHEMA_VERSION,
      wallet: publicKey,
      createdAt: now,
      expiresAt: now + DEFAULT_RECOVERY_TTL_MS,
      stage: "opened",
      escrowId: escrowId.toString(),
      dbJobId: jobIdToUse,
      reason: text,
      onChainDisputeId: null,
      offChainDisputeId: null,
    };

    const res = await openDispute(escrowId, text, {
      onOpened: ({ openTxHash }) => {
        recovery = persistPendingDispute({ ...recovery, stage: "opened", openTxHash });
      },
      onRaised: ({ raiseTxHash, disputeId }) => {
        recovery = persistPendingDispute({
          ...recovery,
          stage: "raised",
          raiseTxHash,
          onChainDisputeId: disputeId.toString(),
        });
      },
    });
    if (!res) return; // the hook surfaced a friendly error
    // Cover hook doubles/tests that resolve without firing progress callbacks.
    recovery = persistPendingDispute({
      ...recovery,
      stage: "raised",
      raiseTxHash: res.hash,
      onChainDisputeId: res.disputeId.toString(),
    });
    setLastHash(res.hash);
    const saved = await saveDispute(escrowId, text, recovery);
    if (saved) void refresh();
  }

  /** Resume a pending dispute setup from its last confirmed stage (#509). */
  async function handleResumeDispute() {
    if (
      !pendingDispute ||
      !publicKey ||
      pendingDispute.wallet !== publicKey ||
      escrowId === null
    ) {
      return;
    }
    setIsResumingDispute(true);
    setDisputeRecoveryError(null);
    setDisputeNote(null);
    let record = pendingDispute;
    try {
      if (record.stage === "opened") {
        const res = await raiseDispute(BigInt(record.escrowId), record.reason);
        if (!res) {
          setDisputeRecoveryError("Raising the dispute did not complete. Try again.");
          return;
        }
        record = persistPendingDispute({
          ...record,
          stage: "raised",
          raiseTxHash: res.hash,
          onChainDisputeId: res.disputeId.toString(),
        });
        setLastHash(res.hash);
      }
      const saved = await saveDispute(BigInt(record.escrowId), record.reason, record);
      if (saved) void refresh();
    } catch (err) {
      setDisputeRecoveryError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsResumingDispute(false);
    }
  }

  async function handleSyncDisputeId(e: React.FormEvent) {
    e.preventDefault();
    if (!publicKey) return;
    const summary = offChainJob?.disputes?.[0];
    if (!summary) {
      setSyncError("There is no off-chain dispute record to link.");
      return;
    }
    if (!isParticipant) {
      setSyncError("Only a job participant can sync the dispute ID.");
      return;
    }
    const parsed = parseOnChainDisputeId(syncOnChainId.trim());
    if (parsed === null) {
      setSyncError("Enter a valid non-negative on-chain dispute ID.");
      return;
    }
    setIsSyncingDispute(true);
    setSyncError(null);
    try {
      const token = await authenticate(publicKey, signMessage);
      const updated = await linkDisputeId(summary.id, parsed, token);
      setOffChainJob((prev) => {
        if (!prev) return prev;
        const current = prev.disputes?.[0];
        if (!current) return prev;
        return {
          ...prev,
          disputes: [
            {
              ...current,
              onChainId: parsed.toString(),
              status: updated?.status ?? current.status,
            },
          ],
        };
      });
      setSyncOnChainId("");
      if (pendingDispute?.offChainDisputeId === summary.id) {
        clearPendingDispute();
        setPendingDispute(null);
      }
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : "Could not sync the dispute ID");
    } finally {
      setIsSyncingDispute(false);
    }
  }

  async function handleApproveSplit(e: React.FormEvent) {
    e.preventDefault();
    if (!publicKey) return;
    setSplitSuccessNote(null);
    setSplitError(null);
    if (!panelArbitrators || !panelArbitrators.includes(publicKey)) {
      setSplitError("Only an arbitrator panel member can approve a split.");
      return;
    }
    const disputeIdToUse = confirmedOnChainDisputeId;
    if (disputeIdToUse === null) {
      setSplitError(
        "This dispute is not linked to a confirmed on-chain dispute ID yet, so approval is disabled.",
      );
      return;
    }
    if (isPending("dispute", disputeIdToUse.toString())) return;

    const clientShareStroops = (unreleasedAmount * BigInt(splitClientPercent)) / 100n;
    const freelancerShareStroops = unreleasedAmount - clientShareStroops;

    const res = await approveDisputeSplit(disputeIdToUse, clientShareStroops, freelancerShareStroops);
    if (res) {
      setLastHash(res.hash);
      setSplitSuccessNote(`Split approved: ${splitClientPercent}% client / ${100 - splitClientPercent}% freelancer.`);
      setApprovalsReloadKey((k) => k + 1);
      try {
        const rec = await getDisputeRecord(disputeIdToUse);
        setDisputeRecord(rec);
      } catch {
        // ignore
      }
    }
  }

  /**
   * Finalize an approved dispute from the UI (#512): rebuild the shares from
   * the remaining escrow balance, validate with the API, then submit
   * `dispute.arbitrate` through the connected arbitrator wallet.
   */
  async function handleResolveDispute() {
    if (!publicKey || escrowId === null) return;
    setResolveError(null);
    setResolveNote(null);

    if (!panelArbitrators || !panelArbitrators.includes(publicKey)) {
      setResolveError("Only an arbitrator panel member can finalize this dispute.");
      return;
    }
    const chainId = confirmedOnChainDisputeId;
    if (chainId === null) {
      setResolveError(
        "This dispute has no confirmed on-chain dispute ID yet. Sync the dispute link first.",
      );
      return;
    }
    if (isPending("resolve", chainId.toString())) return;
    if (!disputeRecord) {
      setResolveError("The on-chain dispute state has not loaded yet. Try again shortly.");
      return;
    }
    if (disputeRecord.status === "Resolved") {
      setResolveError("This dispute is already resolved.");
      return;
    }
    if (disputeRecord.status !== "UnderReview") {
      setResolveError(
        "At least one panel approval is required before the dispute can be finalized.",
      );
      return;
    }
    const offChainDisputeId = offChainJob?.disputes?.[0]?.id;
    if (!offChainDisputeId) {
      setResolveError("The dispute has no off-chain record to validate resolution against.");
      return;
    }

    const clientShareStroops = (unreleasedAmount * BigInt(splitClientPercent)) / 100n;
    const freelancerShareStroops = unreleasedAmount - clientShareStroops;

    try {
      const token = await authenticate(publicKey, signMessage);
      await requestDisputeResolve(
        offChainDisputeId,
        {
          clientShare: fromBaseUnits(clientShareStroops, decimals),
          freelancerShare: fromBaseUnits(freelancerShareStroops, decimals),
        },
        token,
      );
    } catch (err) {
      setResolveError(
        err instanceof Error ? err.message : "Could not prepare the dispute resolution",
      );
      return;
    }

    const res = await resolveDispute(chainId, clientShareStroops, freelancerShareStroops);
    if (!res) {
      setResolveError("Dispute resolution was not confirmed. Check the error and try again.");
      return;
    }

    setLastHash(res.hash);
    const confirmedAt = Date.now();
    setResolveNote(`Dispute #${chainId.toString()} finalized on-chain. Transaction confirmed.`);
    saveDisputeResolution({
      version: RECOVERY_SCHEMA_VERSION,
      wallet: publicKey,
      disputeId: offChainDisputeId,
      onChainDisputeId: chainId.toString(),
      txHash: res.hash,
      status: "confirmed",
      clientShare: formatAmount(clientShareStroops, decimals),
      freelancerShare: formatAmount(freelancerShareStroops, decimals),
      confirmedAt,
      expiresAt: confirmedAt + DEFAULT_RECOVERY_TTL_MS,
    });

    try {
      const rec = await getDisputeRecord(chainId);
      if (rec) setDisputeRecord(rec);
    } catch {
      // Keep the last known record; refresh below will retry.
    }
    void refresh();
    const jobIdForRefresh = cachedJobId ?? offChainJob?.id ?? null;
    if (jobIdForRefresh) void loadJobDeliverables(jobIdForRefresh);
  }

  async function handleUploadDeliverable(e: React.FormEvent, milestoneIndex: number) {
    e.preventDefault();
    if (!selectedFile || !publicKey) return;
    setUploading(true);
    setUploadError(null);
    setUploadSuccess(null);
    try {
      const fileUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(new Error("Failed to read file"));
        reader.readAsDataURL(selectedFile);
      });

      let targetJobId = offChainJobId || cachedJobId;
      if (!targetJobId && escrowId !== null) {
        targetJobId = await findJobIdByEscrow(escrowId);
        if (targetJobId) setCachedJobId(targetJobId);
      }
      if (!targetJobId) {
        throw new Error("Could not find matching job record to attach deliverable");
      }

      const token = await authenticate(publicKey, signMessage);
      const newDeliv = await uploadJobMilestoneDeliverable(
        targetJobId,
        milestoneIndex,
        {
          fileName: selectedFile.name,
          fileUrl,
          fileSize: selectedFile.size,
          fileType: selectedFile.type,
          description: deliverableDesc.trim() || undefined,
        },
        token,
      );

      setDeliverables((prev) => ({
        ...prev,
        [milestoneIndex]: [newDeliv, ...(prev[milestoneIndex] || [])],
      }));
      setUploadSuccess("Deliverable attached successfully!");
      setSelectedFile(null);
      setDeliverableDesc("");
      setTimeout(() => {
        setAttachingMilestoneIndex(null);
        setUploadSuccess(null);
      }, 1500);
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : "Failed to upload deliverable");
    } finally {
      setUploading(false);
    }
  }

  /**
   * Store the off-chain dispute row: the reason, plus the id `raise` returned.
   *
   * The dispute is already on-chain by this point, so a failure here must not
   * read as one — it is reported as its own note, because the panel reads the
   * row and the row is the only copy of the reason. Each successful off-chain
   * step is persisted in the recovery record so a retry never creates a second
   * dispute row (issue #509).
   */
  async function saveDispute(
    escrow: bigint,
    text: string,
    recovery: PendingDisputeRecord,
  ): Promise<boolean> {
    if (!publicKey) return false;
    let record = recovery;
    try {
      let jobIdToUse = record.dbJobId ?? cachedJobId;
      if (!jobIdToUse) {
        jobIdToUse = await findJobIdByEscrow(escrow);
        if (jobIdToUse) setCachedJobId(jobIdToUse);
      }
      if (jobIdToUse && jobIdToUse !== record.dbJobId) {
        record = persistPendingDispute({ ...record, dbJobId: jobIdToUse });
      }
      if (!jobIdToUse) {
        setDisputeNote(
          "The dispute is on-chain. This job has no off-chain record, so the reason was not stored.",
        );
        return false;
      }
      const token = await authenticate(publicKey, signMessage);
      let offChainDisputeId = record.offChainDisputeId;
      const txHash = record.raiseTxHash || undefined;
      if (!offChainDisputeId) {
        const { dispute } = await createDispute(
          { jobId: jobIdToUse, reason: text, ...(txHash ? { txHash } : {}) },
          token,
        );
        offChainDisputeId = dispute.id;
        record = persistPendingDispute({
          ...record,
          stage: "recorded",
          dbJobId: jobIdToUse,
          offChainDisputeId,
        });
      }
      if (!record.onChainDisputeId) {
        throw new Error("Missing on-chain dispute id");
      }
      const onChainId = BigInt(record.onChainDisputeId);
      await linkDisputeId(offChainDisputeId, onChainId, token, txHash);

      setOffChainJob((prev) => {
        if (!prev) return prev;
        const existing = prev.disputes?.[0];
        return {
          ...prev,
          disputes: [
            {
              ...(existing ?? { reason: text, status: "RAISED" }),
              id: offChainDisputeId,
              onChainId: record.onChainDisputeId,
              status: existing && existing.status !== "PENDING" ? existing.status : "RAISED",
            },
          ],
        };
      });
      clearPendingDispute();
      setPendingDispute(null);
      setDisputeRecoveryError(null);
      void loadJobDeliverables(jobIdToUse);
      return true;
    } catch (err) {
      setDisputeNote(
        `The dispute is on-chain, but its record was not saved: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return false;
    }
  }

  return (
    <Layout>
      <h1>Job #{id}</h1>

      {!publicKey && (
        <p>
          <button onClick={() => void connect()}>Connect a wallet</button> to act on this
          job. Reading it needs no wallet.
        </p>
      )}

      {(error || loadError) && (
        <div className="error-state">
          <p role="alert" aria-live="assertive" className="alert alert-error">
            {error ?? loadError}
          </p>
          <button
            type="button"
            className="btn-retry"
            onClick={() => {
              setReadFailure(null);
              void refresh();
            }}
          >
            Retry
          </button>
        </div>
      )}

      {hasPendingWrite() && (
        <div
          role="status"
          aria-live="polite"
          className="transaction-status pending"
        >
          <span aria-hidden="true">⏳</span>
          <span>Signing transaction… awaiting ledger confirmation</span>
        </div>
      )}

      {!escrow && !error && !loadError && <JobDetailSkeleton />}

      {escrow && (
        <>
          <p className="job-actions">
            <Link to={`/jobs/${escrowId}/receipt`}>View receipt</Link>
          </p>
          <p>
            Status: <StatusBadge status={escrow.status} />
            {offChainJob?.isVerified && (
              <> <StatusBadge status={offChainJob.verificationSource ?? "Verified Grant"} /></>
            )}
          </p>
          {isRefunded && (
            <p className="muted" data-testid="escrow-refunded-note">
              This escrow was refunded. All unreleased milestone amounts were returned to the
              client and are no longer payable or reclaimable.
            </p>
          )}
          <p>
            Client: <AddressField address={escrow.client} label="Client address" qr />
            {isClient && " (you)"}
            <br />
            Freelancer:{" "}
            <AddressField address={escrow.freelancer} label="Freelancer address" qr />
            {isFreelancer && " (you)"}
            <br />
            Total: <strong>{formatAmount(escrow.total_amount, decimals)}</strong> {symbol}{" "}
            <FiatEstimate
              amount={formatAmount(escrow.total_amount, decimals)}
              asset={symbol}
            />
          </p>

          <h2>Milestones</h2>
          <ol>
            {escrow.milestones.map((m, i) => {
              const remaining = m.amount - m.released_amount;
              const pct =
                m.amount > 0n
                  ? Math.min(100, Math.round((Number(m.released_amount) / Number(m.amount)) * 100))
                  : 0;
              const isPartialOpen = partialMilestoneIndex === i;
              // A milestone is settled once released, or once the escrow itself
              // was terminally refunded (its unreleased remainder went back to
              // the client, so nothing is outstanding).
              const isRefundedMilestone = isRefunded && !m.released;
              const isSettled = m.released || isRefunded;

              return (
                <li key={i} style={{ marginBottom: "1.25rem" }}>
                  <div>
                    {fromBaseUnits(m.amount, decimals)} {symbol}{" "}
                    <FiatEstimate amount={fromBaseUnits(m.amount, decimals)} asset={symbol} /> —{" "}
                    {m.released
                      ? "released"
                      : isRefundedMilestone
                        ? `${fromBaseUnits(m.released_amount, decimals)} released, ${fromBaseUnits(
                            remaining,
                            decimals,
                          )} refunded`
                        : `${fromBaseUnits(m.released_amount, decimals)} released, ${fromBaseUnits(
                            remaining,
                            decimals,
                          )} remaining`}{" "}
                    {!isSettled && m.deadline > 0n && (
                      <span className="muted">
                        · due{" "}
                        <time
                          dateTime={new Date(Number(m.deadline) * 1000).toISOString()}
                        >
                          {formatDeadline(m.deadline)}
                        </time>
                        {secondsUntil(m.deadline, milestoneNow) === 0
                          ? " (overdue)"
                          : ` (${formatRemaining(
                              secondsUntil(m.deadline, milestoneNow),
                            )} left)`}
                      </span>
                    )}{" "}
                    {isClient && isActive && !isSettled && (
                      <>
                        <button
                          disabled={isPending("release", `${escrowId}:${i}`)}
                          aria-busy={isPending("release", `${escrowId}:${i}`)}
                          onClick={() =>
                            void releaseMilestone(escrowId, i).then((res) => {
                              if (res) setLastHash(res.hash);
                              void refresh();
                            })
                          }
                        >
                          Release
                        </button>{" "}
                        <button
                          type="button"
                          className="btn-secondary"
                          disabled={isPending("release", `${escrowId}:${i}`)}
                          onClick={() => {
                            if (isPartialOpen) {
                              setPartialMilestoneIndex(null);
                              setPartialAmount("");
                              setPartialError(null);
                            } else {
                              setPartialMilestoneIndex(i);
                              setPartialAmount("");
                              setPartialError(null);
                            }
                          }}
                        >
                          {isPartialOpen ? "Cancel Partial" : "Release Partial"}
                        </button>{" "}
                        {/* Per-milestone reclaim (issue #402): available once
                            this milestone's own deadline passes, and only for
                            the part that has not already been released. */}
                        {m.deadline > 0n &&
                          secondsUntil(m.deadline, milestoneNow) === 0 &&
                          remaining > 0n && (
                            <button
                              type="button"
                              className="btn-secondary"
                              disabled={isPending("reclaim", `${escrowId}:${i}`)}
                              aria-busy={isPending("reclaim", `${escrowId}:${i}`)}
                              title={`Refund this milestone's unreleased ${fromBaseUnits(
                                remaining,
                                decimals,
                              )} ${symbol} to your wallet`}
                              onClick={() => setConfirmMilestoneReclaim(i)}
                            >
                              {isPending("reclaim", `${escrowId}:${i}`)
                                ? "Reclaiming…"
                                : "Reclaim milestone"}
                            </button>
                          )}
                      </>
                    )}
                  </div>

                  <div style={{ marginTop: "0.35rem", marginBottom: "0.5rem" }}>
                    <progress
                      aria-label={`Milestone ${i + 1} release progress`}
                      value={Number(m.released_amount)}
                      max={Number(m.amount)}
                      style={{ width: "100%", height: "8px" }}
                    >
                      {pct}%
                    </progress>
                    <div style={{ fontSize: "0.8rem", color: "var(--muted, #64748b)" }}>
                      {pct}% released ({fromBaseUnits(m.released_amount, decimals)} / {fromBaseUnits(m.amount, decimals)} {symbol})
                      {isRefundedMilestone && (
                        <> · {fromBaseUnits(remaining, decimals)} {symbol} refunded to client</>
                      )}
                    </div>
                  </div>

                  {isClient && isActive && !isSettled && isPartialOpen && (
                    <form
                      noValidate
                      onSubmit={(e) => {
                        e.preventDefault();
                        const numVal = Number(partialAmount);
                        if (!partialAmount || isNaN(numVal) || numVal <= 0) {
                          setPartialError("Please enter a valid amount greater than 0");
                          return;
                        }
                        const partialBase = toBaseUnits(partialAmount, decimals);
                        if (partialBase > remaining) {
                          setPartialError(
                            `Amount cannot exceed remaining balance of ${fromBaseUnits(remaining, decimals)} ${symbol}`,
                          );
                          return;
                        }
                        setPartialError(null);
                        void releasePartial(escrowId, i, partialBase).then((res) => {
                          if (res) setLastHash(res.hash);
                          setPartialMilestoneIndex(null);
                          setPartialAmount("");
                          void refresh();
                        });
                      }}
                      style={{
                        margin: "0.5rem 0",
                        padding: "0.75rem",
                        background: "var(--card-bg, #f8fafc)",
                        border: "1px solid var(--border, #e2e8f0)",
                        borderRadius: "var(--radius, 6px)",
                        maxWidth: "420px",
                      }}
                    >
                      <label
                        htmlFor={`partial-amount-${i}`}
                        style={{ display: "block", marginBottom: "0.5rem", fontSize: "0.9rem" }}
                      >
                        Release Partial Amount ({symbol}):
                        <input
                          id={`partial-amount-${i}`}
                          type="number"
                          step={`0.${"0".repeat(decimals - 1)}1`}
                          min="0"
                          max={fromBaseUnits(remaining, decimals)}
                          value={partialAmount}
                          placeholder={`Max ${fromBaseUnits(remaining, decimals)}`}
                          onChange={(e) => {
                            setPartialAmount(e.target.value);
                            setPartialError(null);
                          }}
                          style={{ display: "block", width: "100%", marginTop: "0.25rem" }}
                          required
                        />
                      </label>
                      {partialError && (
                        <p
                          role="alert"
                          style={{
                            color: "var(--danger, #ef4444)",
                            fontSize: "0.85rem",
                            margin: "0.25rem 0",
                          }}
                        >
                          {partialError}
                        </p>
                      )}
                      <div style={{ display: "flex", gap: "0.5rem", marginTop: "0.5rem" }}>
                        <button
                          type="submit"
                          className="btn-primary"
                          disabled={isPending("release", `${escrowId}:${i}`)}
                          aria-busy={isPending("release", `${escrowId}:${i}`)}
                        >
                          Confirm Partial Release
                        </button>
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => {
                            setPartialMilestoneIndex(null);
                            setPartialAmount("");
                            setPartialError(null);
                          }}
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  )}

                {/* Deliverables for this milestone (issue #65). */}
                <div
                  style={{
                    marginTop: "0.5rem",
                    padding: "0.5rem",
                    background: "var(--bg)",
                    borderRadius: "var(--radius)",
                  }}
                >
                  <strong>Deliverables:</strong>
                  {!deliverables[i] || deliverables[i].length === 0 ? (
                    <p className="muted" style={{ margin: "0.25rem 0", fontSize: "0.9rem" }}>
                      No deliverable files attached yet.
                    </p>
                  ) : (
                    <ul
                      style={{
                        margin: "0.25rem 0",
                        paddingLeft: "1.25rem",
                        fontSize: "0.9rem",
                      }}
                    >
                      {deliverables[i].map((d) => (
                        <li key={d.id}>
                          <a
                            href={d.fileUrl}
                            download={d.fileName}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {d.fileName}
                          </a>
                          {d.fileSize ? ` (${(d.fileSize / 1024).toFixed(1)} KB)` : ""}
                          {d.description ? ` — ${d.description}` : ""}
                        </li>
                      ))}
                    </ul>
                  )}

                  {isFreelancer && isActive && !isSettled && (
                    <div style={{ marginTop: "0.5rem" }}>
                      <button
                        type="button"
                        onClick={() => {
                          setAttachingMilestoneIndex(attachingMilestoneIndex === i ? null : i);
                          setUploadError(null);
                          setUploadSuccess(null);
                        }}
                      >
                        {attachingMilestoneIndex === i
                          ? "Cancel Attachment"
                          : "Attach Deliverable"}
                      </button>

                      {attachingMilestoneIndex === i && (
                        <form
                          onSubmit={(e) => void handleUploadDeliverable(e, i)}
                          style={{
                            marginTop: "0.5rem",
                            padding: "0.5rem",
                            border: "1px solid var(--border)",
                            borderRadius: "var(--radius)",
                            background: "var(--surface)",
                          }}
                        >
                          <label>
                            Select File
                            <br />
                            <input
                              type="file"
                              accept=".pdf,.png,.jpg,.jpeg,.zip"
                              onChange={(e) => setSelectedFile(e.target.files?.[0] || null)}
                              required
                            />
                          </label>
                          <br />
                          <label style={{ display: "block", marginTop: "0.5rem" }}>
                            Description (optional)
                            <br />
                            <input
                              type="text"
                              value={deliverableDesc}
                              onChange={(e) => setDeliverableDesc(e.target.value)}
                              placeholder="Notes about this deliverable…"
                              size={40}
                            />
                          </label>
                          {uploadError && (
                            <p
                              role="alert"
                              className="alert alert-error"
                              style={{ marginTop: "0.5rem" }}
                            >
                              {uploadError}
                            </p>
                          )}
                          {uploadSuccess && (
                            <p className="alert" style={{ marginTop: "0.5rem" }}>
                              {uploadSuccess}
                            </p>
                          )}
                          <button
                            type="submit"
                            disabled={uploading || !selectedFile}
                            className="btn-primary"
                            style={{ marginTop: "0.5rem" }}
                          >
                            {uploading ? "Uploading…" : "Upload Deliverable"}
                          </button>
                        </form>
                      )}
                    </div>
                  )}
                </div>
              </li>
            );
          })}
          </ol>

          {isParticipant && isActive && (
            <form onSubmit={handleOpenDispute}>
              <p>
                <label htmlFor="dispute-reason">
                  Reason for the dispute
                  <textarea
                    id="dispute-reason"
                    className="form-control"
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    minLength={MIN_REASON}
                    maxLength={1000}
                    rows={3}
                    placeholder="What went wrong? The arbitrator panel reads this."
                    required
                  />
                </label>
              </p>
              {economics ? (
                <p className="muted" data-testid="dispute-economics">
                  Anti-griefing terms:{" "}
                  {BigInt(economics.bondAmount) > 0n
                    ? `a refundable bond of ${economics.bondAmount} base units is escrowed with the dispute and returned on resolution or timeout.`
                    : "no dispute bond is currently required."}{" "}
                  {economics.maxActiveDisputesPerAddress > 0
                    ? `At most ${economics.maxActiveDisputesPerAddress} active disputes are allowed per address.`
                    : "The active-dispute limit is currently disabled."}
                </p>
              ) : economicsError ? (
                <p role="alert" className="alert alert-error">
                  Could not load dispute bond/limit terms: {economicsError}{" "}
                  <button
                    type="button"
                    onClick={() => setEconomicsReloadKey((k) => k + 1)}
                  >
                    Retry terms
                  </button>
                </p>
              ) : (
                <p className="muted" role="status">
                  Loading dispute bond/limit terms…
                </p>
              )}
              <button
                type="submit"
                disabled={reason.trim().length < MIN_REASON || isPending("dispute", `${escrowId}`) || pendingDispute !== null}
                aria-busy={isPending("dispute", `${escrowId}`)}
                title={
                  reason.trim().length < MIN_REASON
                    ? `A reason of at least ${MIN_REASON} characters is required`
                    : pendingDispute
                      ? "Resume the pending dispute setup first"
                      : "Freeze the escrow and raise a dispute"
                }
              >
                {isPending("dispute", `${escrowId}`) ? "Opening…" : "Open dispute"}
              </button>
            </form>
          )}
          {disputeNote && (
            <p role="status" aria-live="polite" className="muted">
              {disputeNote}
            </p>
          )}

          {pendingDispute && publicKey === pendingDispute.wallet && (
            <div className="alert alert-error" role="status" aria-live="polite">
              <strong>Dispute setup incomplete.</strong>{" "}
              {pendingDispute.stage === "opened" && (
                <>
                  The escrow is frozen on-chain
                  {pendingDispute.openTxHash && (
                    <>
                      {" "}
                      (tx{" "}
                      {pendingDispute.openTxHash === lastHash ? (
                        <code>{pendingDispute.openTxHash}</code>
                      ) : (
                        <TransactionLink hash={pendingDispute.openTxHash} />
                      )}
                      )
                    </>
                  )}
                  , but the dispute has not been raised yet.
                </>
              )}
              {pendingDispute.stage === "raised" && (
                <>
                  The dispute is raised on-chain
                  {pendingDispute.onChainDisputeId && (
                    <> (id {pendingDispute.onChainDisputeId})</>
                  )}
                  {pendingDispute.raiseTxHash && (
                    <>
                      {" "}
                      (tx{" "}
                      {pendingDispute.raiseTxHash === lastHash ? (
                        <code>{pendingDispute.raiseTxHash}</code>
                      ) : (
                        <TransactionLink hash={pendingDispute.raiseTxHash} />
                      )}
                      )
                    </>
                  )}
                  , but its off-chain record or on-chain link did not complete.
                </>
              )}
              {pendingDispute.stage === "recorded" && (
                <>
                  The off-chain dispute record exists
                  {pendingDispute.offChainDisputeId && (
                    <> (id {pendingDispute.offChainDisputeId})</>
                  )}
                  , but linking on-chain dispute id {pendingDispute.onChainDisputeId ?? "unknown"} did not complete.
                </>
              )}{" "}
              {disputeRecoveryError && <span role="alert">{disputeRecoveryError}</span>}{" "}
              <button
                type="button"
                className="btn-primary"
                onClick={() => void handleResumeDispute()}
                disabled={isResumingDispute || isPending("dispute", `${escrowId}`)}
                aria-busy={isResumingDispute}
              >
                {isResumingDispute ? "Resuming…" : "Resume dispute setup"}
              </button>
            </div>
          )}
          {isDisputed && (
            <section>
              <p className="muted">This escrow is frozen pending arbitration.</p>
              {disputeDeadline !== null &&
                (deadlinePassed ? (
                  <p className="muted">
                    The dispute timelock has passed. Unreleased funds ({formatAmount(unreleasedAmount, decimals)} {symbol}) can be reclaimed.
                  </p>
                ) : (
                  <p className="muted">
                    Reclaimable only after {""}
                    <time dateTime={new Date(Number(disputeDeadline) * 1000).toISOString()}>
                      {formatDeadline(disputeDeadline)}
                    </time>{" "}
                    ({formatRemaining(secondsUntil(disputeDeadline, now))} left).
                  </p>
                ))}
              {isClient && (
                <button
                  disabled={!deadlinePassed || isPending("reclaim", `${escrowId}`)}
                  aria-busy={isPending("reclaim", `${escrowId}`)}
                  title={
                    deadlinePassed
                      ? `Refund the unreleased funds (${formatAmount(unreleasedAmount, decimals)} ${symbol}) to your wallet`
                      : "The dispute timelock has not passed yet"
                  }
                  onClick={() => setConfirmReclaimType("disputed")}
                >
                  {isPending("reclaim", `${escrowId}`)
                    ? "Reclaiming…"
                    : "Reclaim after timeout"}
                </button>
              )}

              {/* Multi-arbitrator voting progress and approval status (#257, #518, #519) */}
              <div className="dispute-panel" data-testid="dispute-panel">
                <h4>Multi-Arbitrator Panel & Voting Progress</h4>

                {/* Dispute ids are independent from escrow ids (#511). Until the
                    off-chain row has a confirmed on-chain dispute id, voting and
                    resolution stay disabled and the link can be synced safely. */}
                {confirmedOnChainDisputeId === null && (
                  <div className="alert alert-error" role="status">
                    <strong>Dispute linking pending.</strong> No confirmed on-chain
                    dispute ID is linked to this job yet. Voting and finalization are
                    disabled until the link is confirmed.
                    {!publicKey && (
                      <p className="muted">
                        Connect a wallet to check whether you can sync the dispute link.
                      </p>
                    )}
                    {publicKey && !isParticipant && (
                      <p className="muted">
                        Only a job participant can sync the dispute link.
                      </p>
                    )}
                    {isParticipant && disputeSummary && !pendingDispute && (
                      <form onSubmit={handleSyncDisputeId} className="dispute-sync-form">
                        <label htmlFor="sync-onchain-dispute-id">
                          On-chain dispute ID{" "}
                          <input
                            id="sync-onchain-dispute-id"
                            className="form-control"
                            value={syncOnChainId}
                            onChange={(e) => setSyncOnChainId(e.target.value)}
                            inputMode="numeric"
                            placeholder="e.g. 0"
                          />
                        </label>{" "}
                        <button
                          type="submit"
                          disabled={isSyncingDispute || syncOnChainId.trim().length === 0}
                          aria-busy={isSyncingDispute}
                        >
                          {isSyncingDispute ? "Syncing…" : "Sync dispute ID"}
                        </button>
                        {syncError && (
                          <p role="alert" className="alert alert-error">
                            {syncError}
                          </p>
                        )}
                      </form>
                    )}
                    {isParticipant && disputeSummary && pendingDispute && (
                      <p className="muted">
                        Use “Resume dispute setup” above to finish linking the recorded
                        dispute.
                      </p>
                    )}
                    {isParticipant && !disputeSummary && (
                      <p className="muted">
                        No off-chain dispute record was found for this job yet.
                      </p>
                    )}
                  </div>
                )}

                {panelError ? (
                  <div role="alert" className="alert alert-error">
                    Could not read arbitration panel configuration: {panelError}{" "}
                    <button
                      type="button"
                      onClick={() => void refresh()}
                      disabled={panelLoading}
                    >
                      {panelLoading ? "Retrying…" : "Retry panel read"}
                    </button>
                  </div>
                ) : panelArbitrators !== null && disputeThreshold !== null ? (
                  <>
                    {panelArbitrators.length === 0 ? (
                      <p className="muted" role="status">
                        No arbitrators are configured on-chain; voting and approval
                        actions are unavailable.
                      </p>
                    ) : (
                      <>
                        {approvalsLoading ? (
                          <p role="status" className="muted">
                            Loading approval records…
                          </p>
                        ) : approvalsError ? (
                          <p role="alert" className="alert alert-error">
                            {approvalsError}{" "}
                            <button
                              type="button"
                              onClick={() => setApprovalsReloadKey((k) => k + 1)}
                            >
                              Retry approvals
                            </button>
                          </p>
                        ) : (
                          (() => {
                            const activeApprovals = (approvalsData?.approvals ?? []).filter(
                              (a) =>
                                panelVersion !== null &&
                                a.panelVersion === panelVersion &&
                                panelArbitrators.includes(a.arbitrator),
                            );
                            const count = new Set(
                              activeApprovals.map((a) => a.arbitrator),
                            ).size;
                            return (
                              <>
                                <div className="dispute-voting-progress">
                                  <p>
                                    <strong>Approval Progress:</strong>{" "}
                                    <span className="badge badge-active">
                                      {count} of {disputeThreshold} approvals
                                      {count >= disputeThreshold
                                        ? ""
                                        : " required"}
                                    </span>{" "}
                                    ({disputeThreshold} of {panelArbitrators.length}{" "}
                                    panel members required
                                    {panelVersion !== null
                                      ? ` · active panel v${panelVersion}`
                                      : ""}
                                    )
                                  </p>
                                  <progress
                                    value={Math.min(count, disputeThreshold)}
                                    max={disputeThreshold}
                                    style={{ width: "100%", height: "8px" }}
                                  />
                                </div>

                                {disputeRecord?.status === "Resolved" && (
                                  <p className="alert alert-success" role="status">
                                    Dispute resolution confirmed on-chain with{" "}
                                    {count} recorded approval
                                    {count === 1 ? "" : "s"} for the active panel.
                                  </p>
                                )}

                                {approvalsData && approvalsData.approvals.length > 0 && (
                                  <div className="approval-audit">
                                    <h5>Recorded Approvals</h5>
                                    <ul>
                                      {approvalsData.approvals.map((approval) => {
                                        const valid =
                                          panelVersion !== null &&
                                          approval.panelVersion === panelVersion;
                                        return (
                                          <li key={approval.id}>
                                            <code title={approval.arbitrator}>
                                              {shortAddress(approval.arbitrator)}
                                            </code>{" "}
                                            · client {approval.clientShare} / freelancer{" "}
                                            {approval.freelancerShare} · panel v
                                            {approval.panelVersion}{" "}
                                            <span
                                              className={
                                                valid
                                                  ? "badge badge-active"
                                                  : "badge"
                                              }
                                            >
                                              {valid
                                                ? "Active panel"
                                                : "Stale (older panel)"}
                                            </span>
                                            {approval.txHash && (
                                              <>
                                                {" "}
                                                ·{" "}
                                                <code title={approval.txHash}>
                                                  tx {approval.txHash.slice(0, 10)}…
                                                </code>
                                              </>
                                            )}
                                          </li>
                                        );
                                      })}
                                    </ul>
                                  </div>
                                )}
                              </>
                            );
                          })()
                        )}
                      </>
                    )}

                    {panelArbitrators.length > 0 && (
                      <div className="arbitrator-list">
                        <h5>Panel Arbitrators ({panelArbitrators.length})</h5>
                        <ul>
                          {panelArbitrators.map((arb) => {
                            const isMe = arb === publicKey;
                            return (
                              <li key={arb}>
                                <code>{shortAddress(arb)}</code>
                                {isMe && (
                                  <span className="badge badge-active">
                                    You (Arbitrator)
                                  </span>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}

                {splitSuccessNote && (
                  <p className="alert alert-success" role="status">
                    {splitSuccessNote}
                  </p>
                )}
                {splitError && (
                  <p role="alert" className="alert alert-error">
                    {splitError}
                  </p>
                )}

                {publicKey && isPanelArbitrator && disputeRecord?.status !== "Resolved" && (
                  <form onSubmit={handleApproveSplit} className="dispute-vote-form">
                    <h5>Cast Arbitrator Vote</h5>
                    <label>
                      Client Share (%):
                      <input
                        type="number"
                        min="0"
                        max="100"
                        value={splitClientPercent}
                        onChange={(e) =>
                          setSplitClientPercent(
                            Math.max(0, Math.min(100, Math.round(Number(e.target.value) || 0))),
                          )
                        }
                      />
                    </label>
                    <p className="muted">Freelancer receives remainder: {100 - splitClientPercent}%</p>
                    {confirmedOnChainDisputeId === null && (
                      <p className="muted">
                        Approving is disabled until the on-chain dispute ID is synced.
                      </p>
                    )}
                    <button
                      type="submit"
                      disabled={confirmedOnChainDisputeId === null || approvePending}
                      aria-busy={approvePending}
                      title={
                        confirmedOnChainDisputeId === null
                          ? "Sync the on-chain dispute ID before approving"
                          : "Cast your approval vote for this split"
                      }
                    >
                      {approvePending ? "Approving Split…" : "Approve Split"}
                    </button>
                  </form>
                )}

                {/* Finalize an approved dispute on-chain (#512). */}
                <div className="dispute-resolution" data-testid="dispute-resolution">
                  <h5>Finalize Dispute</h5>
                  <p className="muted">
                    Only a member of the arbitrator panel can submit the approved split
                    on-chain to complete the dispute and release the remaining funds.
                  </p>
                  {!publicKey && (
                    <p className="muted">
                      Connect the wallet of a panel arbitrator to finalize this dispute.
                    </p>
                  )}
                  {publicKey && !isPanelArbitrator && (
                    <p className="muted" data-testid="resolve-disabled-reason">
                      Only an arbitrator panel member can finalize this dispute.
                    </p>
                  )}
                  {isPanelArbitrator && (
                    <>
                      <button
                        type="button"
                        className="btn-primary"
                        onClick={() => void handleResolveDispute()}
                        disabled={resolveDisabled}
                        aria-busy={resolvePending}
                        title={
                          resolveDisabledReason ??
                          "Submit the approved split on-chain to complete the dispute"
                        }
                      >
                        {resolvePending ? "Finalizing…" : "Finalize Resolution"}
                      </button>
                      {resolveDisabledReason && disputeRecord?.status !== "Resolved" && (
                        <p className="muted" data-testid="resolve-disabled-reason">
                          {resolveDisabledReason}
                        </p>
                      )}
                      {disputeRecord?.status === "UnderReview" && disputeThreshold > 1 && (
                        <p className="muted">
                          The dispute contract requires {disputeThreshold} matching panel
                          approvals; a premature finalization is rejected on-chain.
                        </p>
                      )}
                      {resolveError && (
                        <p role="alert" className="alert alert-error">
                          {resolveError}
                        </p>
                      )}
                      {resolveNote && (
                        <p role="status" className="alert alert-success">
                          {resolveNote}
                        </p>
                      )}
                      {matchingSavedResolution && !resolveNote && (
                        <p className="muted">
                          Last confirmed resolution transaction:{" "}
                          <TransactionLink hash={matchingSavedResolution.txHash} />
                        </p>
                      )}
                    </>
                  )}
                </div>
                      </>
                    ) : null}
              </div>

              {/* Notes and attachments the parties submitted (#78). The
                  off-chain dispute row is the id the evidence API scopes to;
                  it is loaded for participants once the job resolves. */}
              {isParticipant && offChainJob?.disputes?.[0] && (
                <DisputeEvidence
                  disputeId={offChainJob.disputes[0].id}
                  status={offChainJob.disputes[0].status}
                />
              )}
            </section>
          )}

          {isCreated && isClient && (
            <section>
              <p className="muted">
                This escrow has not been funded. Cancelling closes it on-chain as{" "}
                Cancelled; no funds move because none were ever deposited, and it can no
                longer be funded afterwards.
              </p>
              <button
                disabled={isPending("cancel", `${escrowId}`)}
                aria-busy={isPending("cancel", `${escrowId}`)}
                title="Close this unfunded escrow on-chain"
                onClick={() => setConfirmCancel(true)}
              >
                {isPending("cancel", `${escrowId}`) ? "Cancelling…" : "Cancel escrow"}
              </button>
            </section>
          )}

          {isActive && isClient && escrow.expiry > 0n && BigInt(now) > escrow.expiry && (
            <section>
              <p className="muted">
                This escrow has passed its safety expiry. Unreleased funds ({formatAmount(unreleasedAmount, decimals)} {symbol}) can be reclaimed.
              </p>
              <button
                disabled={isPending("reclaim", `${escrowId}`)}
                aria-busy={isPending("reclaim", `${escrowId}`)}
                title={`Refund the unreleased funds (${formatAmount(unreleasedAmount, decimals)} ${symbol}) to your wallet`}
                onClick={() => setConfirmReclaimType("expired")}
              >
                {isPending("reclaim", `${escrowId}`)
                  ? "Reclaiming…"
                  : "Reclaim expired escrow"}
              </button>
            </section>
          )}

          {showRatingForm && (
            <section>
              <h2>Rate your counterparty</h2>
              <p className="muted">
                Ratings are recorded on-chain and cannot be changed or removed.
              </p>
              <form onSubmit={handleRate}>
                <fieldset disabled={isPending("rate")}>
                  <legend>Score</legend>
                  {SCORES.map((n) => (
                    <label key={n} htmlFor={`rating-score-${n}`}>
                      <input
                        type="radio"
                        id={`rating-score-${n}`}
                        name="score"
                        value={n}
                        checked={score === n}
                        onChange={() => setScore(n)}
                      />{" "}
                      {n}★
                    </label>
                  ))}
                </fieldset>
                <p>
                  <label htmlFor="rating-comment">
                    Comment (optional)
                    <textarea
                      id="rating-comment"
                      className="form-control"
                      value={comment}
                      onChange={(e) => setComment(e.target.value)}
                      maxLength={500}
                      rows={2}
                    />
                  </label>
                </p>
                <button
                  type="submit"
                  disabled={score < 1 || isPending("rate")}
                  aria-busy={isPending("rate")}
                >
                  {isPending("rate") ? "Submitting…" : "Submit rating"}
                </button>
                {isPending("rate") && (
                  <p role="status" aria-live="polite" className="muted" style={{ marginTop: "0.5rem" }}>
                    Submitting rating to Stellar ledger…
                  </p>
                )}
              </form>
            </section>
          )}

          {ratingDone && (
            <p role="status" aria-live="polite">
              {alreadyRated ? "You've already rated this job." : "Thanks — your rating was submitted."}{" "}
              <Link to={`/profile/${counterparty}`}>View reputation →</Link>
            </p>
          )}
          {commentNote && (
            <p role="status" aria-live="polite" className="muted">
              {commentNote}
            </p>
          )}

          {/* Only a participant has a conversation to read, and only once the
              off-chain job that scopes it has been found. */}
          {isParticipant &&
            (jobId !== null ? (
              <Conversation jobId={jobId} />
            ) : jobLookupDone ? (
              <section className="conversation">
                <h2>Messages</h2>
                <p className="muted">
                  Messaging is unavailable for this job: it has no off-chain record to
                  scope the conversation to.
                </p>
              </section>
            ) : null)}

          {lastHash && (
            <div role="status" aria-live="polite" className="transaction-status confirmed">
              <span aria-hidden="true">✓</span>
              <span>
                Last transaction:{" "}
                <TransactionLink hash={lastHash} />
                {escrow && (
                  <>
                    {" "}·{" "}
                    <a
                      href={explorerContractUrl(escrow.token)}
                      target="_blank"
                      rel="noreferrer"
                      title={`Token contract: ${escrow.token}`}
                    >
                      View {symbol} contract
                    </a>
                  </>
                )}
              </span>
            </div>
          )}

          {confirmReclaimType && (
            <ConfirmModal
              isOpen={true}
              title={
                confirmReclaimType === "disputed"
                  ? "Confirm Dispute Timelock Reclaim"
                  : "Confirm Expired Escrow Reclaim"
              }
              description={
                confirmReclaimType === "disputed"
                  ? "The dispute timelock has elapsed without arbitrator resolution. Confirming will close the escrow, permanently refund all unreleased funds back to your wallet, and mark every unreleased milestone as refunded."
                  : "This escrow has passed its on-chain safety expiration date. Confirming will close the job permanently, return all unreleased escrowed funds to your wallet, and mark every unreleased milestone as refunded."
              }
              amount={formatAmount(unreleasedAmount, decimals)}
              assetSymbol={symbol}
              confirmLabel={confirmReclaimType === "disputed" ? "Confirm Reclaim" : "Confirm Expired Reclaim"}
              cancelLabel="Cancel"
              isDangerous={true}
              isPending={isPending("reclaim", `${escrowId}`)}
              onCancel={() => setConfirmReclaimType(null)}
              onConfirm={() => {
                const type = confirmReclaimType;
                setConfirmReclaimType(null);
                if (type === "disputed") {
                  void reclaimDisputed(escrowId).then((res) => {
                    if (res) setLastHash(res.hash);
                    void refresh();
                  });
                } else if (type === "expired") {
                  void reclaimExpired(escrowId).then((res) => {
                    if (res) setLastHash(res.hash);
                    void refresh();
                  });
                }
              }}
            />
          )}

          {confirmMilestoneReclaim !== null && escrow && (
            <ConfirmModal
              isOpen={true}
              title="Confirm Milestone Reclaim"
              description={`Milestone ${confirmMilestoneReclaim + 1}'s deadline has passed. Confirming refunds its unreleased balance to your wallet and marks that milestone as refunded; anything already released stays with the freelancer.`}
              amount={formatAmount(
                escrow.milestones[confirmMilestoneReclaim].amount -
                  escrow.milestones[confirmMilestoneReclaim].released_amount,
                decimals,
              )}
              assetSymbol={symbol}
              confirmLabel="Confirm Milestone Reclaim"
              cancelLabel="Cancel"
              isDangerous={true}
              isPending={isPending("reclaim", `${escrowId}:${confirmMilestoneReclaim}`)}
              onCancel={() => setConfirmMilestoneReclaim(null)}
              onConfirm={() => {
                const index = confirmMilestoneReclaim;
                setConfirmMilestoneReclaim(null);
                void reclaimMilestone(escrowId, index).then((res) => {
                  if (res) setLastHash(res.hash);
                  void refresh();
                });
              }}
            />
          )}

          {confirmCancel && (
            <ConfirmModal
              isOpen={true}
              title="Confirm Escrow Cancellation"
              description="This escrow has not been funded. Confirming closes it on-chain as Cancelled; no funds move, and the escrow can no longer be funded."
              amount={formatAmount(escrow.total_amount, decimals)}
              assetSymbol={symbol}
              confirmLabel="Confirm Cancellation"
              cancelLabel="Keep escrow"
              isDangerous={true}
              isPending={isPending("cancel", `${escrowId}`)}
              onCancel={() => setConfirmCancel(false)}
              onConfirm={() => {
                setConfirmCancel(false);
                void cancelEscrow(escrowId).then((res) => {
                  if (res) setLastHash(res.hash);
                  void refresh();
                });
              }}
            />
          )}
        </>
      )}
    </Layout>
  );
}

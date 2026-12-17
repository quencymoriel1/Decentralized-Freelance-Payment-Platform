import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { DisputeContractData } from "../hooks/useEscrow";

// Hoisted so the vi.mock factories below can reference them.
const h = vi.hoisted(() => ({
  escrow: {
    getEscrow: vi.fn(),
    releaseMilestone: vi.fn(),
    releasePartial: vi.fn(),
    openDispute: vi.fn(),
    raiseDispute: vi.fn(),
    resolveDispute: vi.fn(),
    reclaimDisputed: vi.fn(),
    reclaimExpired: vi.fn(),
    reclaimMilestone: vi.fn(),
    cancelEscrow: vi.fn(),
    submitRating: vi.fn(),
    getDisputeDeadline: vi.fn(),
    getArbitrators: vi.fn(async () => ["GARB1", "GARB2", "GARB3"]),
    getDisputeThreshold: vi.fn(async () => 2),
    getPanelVersion: vi.fn(async () => 1),
    getDisputeRecord: vi.fn(async (): Promise<DisputeContractData | null> => null),
    approveDisputeSplit: vi.fn(),
    isPending: vi.fn(() => false),
    hasPendingWrite: vi.fn(() => false),
    error: null as string | null,
    lastFailure: null as { kind: string; code: number | null } | null,
  },
  wallet: {
    publicKey: "GCLIENT" as string | null,
    connect: vi.fn(async () => "GCLIENT"),
    signMessage: vi.fn(async () => "sig"),
  },
  authenticate: vi.fn(async () => "jwt-1"),
  fetchJobs: vi.fn(async () => [] as unknown[]),
  fetchJob: vi.fn(async () => null as unknown),
  fetchJobByEscrow: vi.fn(async (escrowId: string | number | bigint) => {
    const jobs = (await h.fetchJobs()) as Array<Record<string, unknown>>;
    const match = jobs.find(
      (j) =>
        j.escrowId !== undefined &&
        j.escrowId !== null &&
        BigInt(j.escrowId as string | number | bigint) === BigInt(escrowId),
    );
    return match ?? (jobs.length > 0 && jobs[0].escrowId === undefined ? jobs[0] : null);
  }),
  uploadJobMilestoneDeliverable: vi.fn(),
  recordRating: vi.fn(async () => ({ rating: {}, xdr: "x" })),
  createDispute: vi.fn(),
  linkDisputeId: vi.fn(),
  requestDisputeResolve: vi.fn(async () => ({ xdr: "resolve-xdr" })),
  reconcileDispute: vi.fn(),
  // Mounted for a participant once the escrow id resolves to a job id (#64).
  fetchMessages: vi.fn(async () => [] as unknown[]),
  sendMessage: vi.fn(),
  markMessagesRead: vi.fn(async () => 0),
  // Dispute evidence (#78, #517).
  fetchDisputeEvidence: vi.fn(async () => ({
    evidence: [] as unknown[],
    pageInfo: { limit: 20, hasMore: false, nextCursor: null },
    limits: { maxItems: 30, maxBytesPerItem: 2 * 1024 * 1024, maxTotalBytes: 20 * 1024 * 1024 },
    usage: { items: 0, totalBytes: 0 },
  })),
  fetchDisputeEvidenceContent: vi.fn(),
  addDisputeEvidence: vi.fn(),
  // Dispute approvals and anti-griefing economics (#519, #520).
  fetchDisputeApprovals: vi.fn(async () => ({
    disputeId: "dispute-1",
    onChainId: "1",
    panelVersion: 1,
    threshold: 2,
    panel: ["GARB1", "GARB2"],
    approvals: [] as unknown[],
  })),
  fetchDisputeEconomics: vi.fn(async () => ({
    bondAmount: "0",
    maxActiveDisputesPerAddress: 5,
    asset: "base units of the job escrow token",
  })),
}));

vi.mock("react-router-dom", () => ({
  useParams: () => ({ id: "7" }),
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}));

vi.mock("../hooks/wallet-context", () => ({ useWallet: () => h.wallet }));
// Fiat estimates (#76) read an external price feed; no rate in these tests.
vi.mock("../lib/prices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/prices")>()),
  getFiatRates: async () => ({}),
}));
vi.mock("../hooks/useEscrow", () => ({ useEscrow: () => h.escrow }));
vi.mock("../lib/stellar", () => ({
  explorerTxUrl: (hash: string) => `https://stellar.expert/tx/${hash}`,
  explorerContractUrl: (contractId: string) => `https://stellar.expert/contract/${contractId}`,
}));
vi.mock("../lib/api", () => ({
  authenticate: h.authenticate,
  fetchJobs: h.fetchJobs,
  fetchJob: h.fetchJob,
  fetchJobByEscrow: h.fetchJobByEscrow,
  uploadJobMilestoneDeliverable: h.uploadJobMilestoneDeliverable,
  submitRating: h.recordRating,
  createDispute: h.createDispute,
  linkDisputeId: h.linkDisputeId,
  requestDisputeResolve: h.requestDisputeResolve,
  reconcileDispute: h.reconcileDispute,
  fetchMessages: h.fetchMessages,
  sendMessage: h.sendMessage,
  markMessagesRead: h.markMessagesRead,
  fetchDisputeEvidence: h.fetchDisputeEvidence,
  fetchDisputeEvidenceContent: h.fetchDisputeEvidenceContent,
  addDisputeEvidence: h.addDisputeEvidence,
  fetchDisputeApprovals: h.fetchDisputeApprovals,
  fetchDisputeEconomics: h.fetchDisputeEconomics,
}));

import { ContractReadError } from "../lib/errors";
import JobDetail from "./JobDetail";

const CLIENT = "GCLIENT";
const FREELANCER = "GFREELANCER";

const COMPLETED = {
  client: CLIENT,
  freelancer: FREELANCER,
  token: "CTOKEN",
  total_amount: 20_000_000n,
  milestones: [
    { amount: 20_000_000n, released: true, released_amount: 20_000_000n, deadline: 0n },
  ],
  status: "Completed",
  created_at: 0n,
  expiry: 0n,
};

/** A disputed escrow with one milestone still unreleased. */
const DISPUTED = {
  ...COMPLETED,
  status: "Disputed",
  milestones: [
    { amount: 20_000_000n, released: false, released_amount: 0n, deadline: 0n },
  ],
};

/**
 * A funded, undisputed escrow with one milestone still to release — the only
 * state a dispute can be opened from.
 *
 * `BigInt(id)` on a non-numeric `:id` is #106 (tracked separately): the guard
 * that should catch it is unreachable while the conversion throws, so nothing
 * here asserts the crash.
 */
const ACTIVE = {
  ...COMPLETED,
  status: "Active",
  milestones: [
    { amount: 20_000_000n, released: false, released_amount: 0n, deadline: 0n },
  ],
};

/** Current unix seconds — the contract compares against its own ledger clock. */
const nowSeconds = () => Math.floor(Date.now() / 1000);

beforeEach(() => {
  localStorage.clear();
  h.wallet.publicKey = CLIENT;
  h.escrow.getEscrow.mockReset();
  h.escrow.getEscrow.mockResolvedValue(COMPLETED);
  h.escrow.submitRating.mockReset();
  h.escrow.submitRating.mockResolvedValue({ hash: "HASH", result: undefined });
  h.escrow.reclaimDisputed.mockReset();
  h.escrow.reclaimDisputed.mockResolvedValue({ hash: "RECLAIMHASH", result: undefined });
  h.escrow.reclaimExpired.mockReset();
  h.escrow.reclaimExpired.mockResolvedValue({ hash: "RECLAIMEXPIREDHASH", result: undefined });
  h.escrow.reclaimMilestone.mockReset();
  h.escrow.reclaimMilestone.mockResolvedValue({ hash: "RECLAIMMILESTONEHASH", result: undefined });
  h.escrow.cancelEscrow.mockReset();
  h.escrow.cancelEscrow.mockResolvedValue({ hash: "CANCELEXHASH", result: undefined });
  h.escrow.getDisputeDeadline.mockReset();
  h.escrow.getDisputeDeadline.mockResolvedValue(BigInt(nowSeconds() + 3 * 86_400));
  h.escrow.getArbitrators.mockReset();
  h.escrow.getArbitrators.mockResolvedValue(["GARB1", "GARB2", "GARB3"]);
  h.escrow.getDisputeThreshold.mockReset();
  h.escrow.getDisputeThreshold.mockResolvedValue(2);
  h.escrow.getPanelVersion.mockReset();
  h.escrow.getPanelVersion.mockResolvedValue(1);
  h.escrow.getDisputeRecord.mockReset();
  h.escrow.getDisputeRecord.mockResolvedValue(null);
  h.escrow.approveDisputeSplit.mockReset();
  h.escrow.approveDisputeSplit.mockResolvedValue({ hash: "SPLITHASH", result: undefined });
  h.escrow.isPending.mockReset();
  h.escrow.isPending.mockReturnValue(false);
  h.escrow.hasPendingWrite.mockReset();
  h.escrow.hasPendingWrite.mockReturnValue(false);
  h.escrow.error = null;
  h.escrow.lastFailure = null;
  h.fetchJobs.mockReset();
  h.fetchJobs.mockResolvedValue([]);
  h.fetchJobByEscrow.mockReset();
  h.fetchJobByEscrow.mockImplementation(async (escrowId: string | number | bigint) => {
    const jobs = (await h.fetchJobs()) as Array<Record<string, unknown>>;
    const match = jobs.find(
      (j) =>
        j.escrowId !== undefined &&
        j.escrowId !== null &&
        BigInt(j.escrowId as string | number | bigint) === BigInt(escrowId),
    );
    return match ?? (jobs.length > 0 && jobs[0].escrowId === undefined ? jobs[0] : null);
  });
  h.authenticate.mockClear();
  h.recordRating.mockClear();
  h.escrow.openDispute.mockReset();
  h.escrow.openDispute.mockResolvedValue({ hash: "DISPUTEHASH", disputeId: 3n });
  h.escrow.raiseDispute.mockReset();
  h.escrow.raiseDispute.mockResolvedValue({ hash: "RAISEHASH", disputeId: 3n });
  h.escrow.resolveDispute.mockReset();
  h.escrow.resolveDispute.mockResolvedValue({ hash: "RESOLVEHASH", result: undefined });
  h.requestDisputeResolve.mockReset();
  h.requestDisputeResolve.mockResolvedValue({ xdr: "resolve-xdr" });
  h.createDispute.mockReset();
  h.createDispute.mockResolvedValue({
    dispute: { id: "dispute-1", jobId: "job-1", onChainId: null, status: "RAISED", reason: "x" },
    xdr: "open-dispute-xdr",
  });
  h.linkDisputeId.mockReset();
  h.linkDisputeId.mockResolvedValue({ id: "dispute-1", onChainId: 3 });
  h.reconcileDispute.mockReset();
  h.reconcileDispute.mockResolvedValue({
    dispute: { id: "dispute-1", jobId: "job-1", onChainId: "3", status: "RAISED", reason: "x" },
    reconciled: true,
    onChainId: "3",
    verifiedAt: "2026-12-16T00:00:00.000Z",
  });
  localStorage.clear();
  h.fetchDisputeEvidence.mockReset();
  h.fetchDisputeEvidence.mockResolvedValue({
    evidence: [],
    pageInfo: { limit: 20, hasMore: false, nextCursor: null },
    limits: { maxItems: 30, maxBytesPerItem: 2 * 1024 * 1024, maxTotalBytes: 20 * 1024 * 1024 },
    usage: { items: 0, totalBytes: 0 },
  });
  h.fetchDisputeEvidenceContent.mockReset();
  h.addDisputeEvidence.mockReset();
  h.fetchDisputeApprovals.mockReset();
  h.fetchDisputeApprovals.mockResolvedValue({
    disputeId: "dispute-1",
    onChainId: "1",
    panelVersion: 1,
    threshold: 2,
    panel: ["GARB1", "GARB2"],
    approvals: [],
  });
  h.fetchDisputeEconomics.mockReset();
  h.fetchDisputeEconomics.mockResolvedValue({
    bondAmount: "0",
    maxActiveDisputesPerAddress: 5,
    asset: "base units of the job escrow token",
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

/** Render the page and wait for the rating form to appear. */
async function renderCompleted(): Promise<void> {
  render(<JobDetail />);
  await screen.findByRole("heading", { name: "Rate your counterparty" });
}

function submitRatingForm(): void {
  const form = screen
    .getByRole("button", { name: "Submit rating" })
    .closest("form");
  if (!form) throw new Error("rating form not found");
  fireEvent.submit(form);
}

/** The same escrow once its only milestone has been paid out. */
const ACTIVE_RELEASED = {
  ...ACTIVE,
  milestones: [
    { amount: 20_000_000n, released: true, released_amount: 20_000_000n, deadline: 0n },
  ],
};

describe("JobDetail actions", () => {
  beforeEach(() => {
    h.escrow.releaseMilestone.mockReset();
    h.escrow.releaseMilestone.mockResolvedValue({ hash: "RELEASEHASH", result: undefined });
    h.escrow.openDispute.mockReset();
    h.escrow.openDispute.mockResolvedValue({ hash: "DISPUTEHASH", disputeId: 3n });
  });

  it("releases a milestone for the client and links the transaction", async () => {
    h.escrow.getEscrow.mockResolvedValue(ACTIVE);
    render(<JobDetail />);

    fireEvent.click(await screen.findByRole("button", { name: "Release" }));

    await waitFor(() => expect(h.escrow.releaseMilestone).toHaveBeenCalledWith(7n, 0));
    const tx = await screen.findByRole("link", { name: /RELEASE/ });
    expect(tx.getAttribute("href")).toBe("https://stellar.expert/tx/RELEASEHASH");
  });

  it("does not offer a release to the freelancer", async () => {
    // Only the client can move funds out of escrow; the contract enforces it, but
    // the button should never be shown either.
    h.wallet.publicKey = FREELANCER;
    h.escrow.getEscrow.mockResolvedValue(ACTIVE);
    render(<JobDetail />);

    await screen.findByText("Milestones");
    expect(screen.queryByRole("button", { name: "Release" })).toBeNull();
  });

  it("does not offer a release once the job is no longer active", async () => {
    h.escrow.getEscrow.mockResolvedValue(COMPLETED);
    render(<JobDetail />);

    await screen.findByText("Milestones");
    expect(screen.queryByRole("button", { name: "Release" })).toBeNull();
  });

  it("does not offer a release for an already released milestone", async () => {
    h.escrow.getEscrow.mockResolvedValue(ACTIVE_RELEASED);
    render(<JobDetail />);

    await screen.findByText("Milestones");
    expect(screen.queryByRole("button", { name: "Release" })).toBeNull();
  });

  it("freezes every action while a dispute is open", async () => {
    h.escrow.getEscrow.mockResolvedValue(DISPUTED);
    h.escrow.getDisputeDeadline.mockResolvedValue(BigInt(nowSeconds() + 3 * 86_400));
    render(<JobDetail />);

    await screen.findByText(/frozen pending arbitration/i);
    expect(screen.queryByRole("button", { name: "Release" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Open dispute" })).toBeNull();
  });

  it("opens a dispute for a participant while the escrow is active", async () => {
    h.escrow.getEscrow.mockResolvedValue(ACTIVE);
    render(<JobDetail />);

    await screen.findByRole("button", { name: "Open dispute" });
    // The action is gated on a reason the panel can rule on (#86), so the
    // participant has to give one before the contract call can happen.
    const reason = "The milestone was never delivered";
    fireEvent.change(screen.getByLabelText(/Reason for the dispute/), {
      target: { value: reason },
    });
    fireEvent.click(screen.getByRole("button", { name: "Open dispute" }));

    await waitFor(() =>
      expect(h.escrow.openDispute).toHaveBeenCalledWith(7n, reason, expect.any(Object)),
    );
  });

  it("does not offer a dispute to a wallet with no stake in the job", async () => {
    h.wallet.publicKey = "GSTRANGER";
    h.escrow.getEscrow.mockResolvedValue(ACTIVE);
    render(<JobDetail />);

    await screen.findByText("Milestones");
    expect(screen.queryByRole("button", { name: "Open dispute" })).toBeNull();
  });
});

describe("JobDetail load state", () => {
  it("renders the escrow for a visitor with no wallet connected", async () => {
    // #108: a shared /jobs/:id link is a public read, so it must not wait for
    // Freighter (or for a funded wallet) to show the job.
    h.wallet.publicKey = null;
    h.escrow.getEscrow.mockResolvedValue(ACTIVE);
    render(<JobDetail />);

    expect(await screen.findByText("Milestones")).toBeTruthy();
    expect(screen.getByText("Active")).toBeTruthy();
    // The wallet prompt stays, but only for the actions the page offers.
    expect(screen.getByText(/to act on this job/)).toBeTruthy();
    expect(screen.getByText(/Reading it needs no wallet/)).toBeTruthy();
    expect(h.wallet.connect).not.toHaveBeenCalled();
  });

  it("says the job was not found instead of blaming the id", async () => {
    h.escrow.getEscrow.mockRejectedValue(
      new ContractReadError("not-found", "That record was not found."),
    );
    render(<JobDetail />);

    expect((await screen.findByRole("alert")).textContent).toMatch(/check the link/);
    expect(screen.queryByText(/is the id correct/i)).toBeNull();
  });

  it("reports a network problem as a network problem, with a retry", async () => {
    h.escrow.getEscrow.mockRejectedValue(
      new ContractReadError("unavailable", "Failed to fetch"),
    );
    render(<JobDetail />);

    expect((await screen.findByRole("alert")).textContent).toMatch(/Couldn't reach Stellar/);
    expect(screen.queryByText(/check the link/)).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("shows the error the hook surfaced", async () => {
    h.escrow.error = "Could not reach the network.";
    render(<JobDetail />);

    expect((await screen.findByRole("alert")).textContent).toBe("Could not reach the network.");
  });
});

describe("JobDetail rating", () => {
  it("offers the participant a rating form on a completed job", async () => {
    await renderCompleted();

    expect(screen.getAllByRole("radio")).toHaveLength(5);
    // No score chosen yet, so the form cannot be submitted.
    const submit = screen.getByRole("button", { name: "Submit rating" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
  });

  it("submits the rating on-chain and links the hash and the counterparty profile", async () => {
    await renderCompleted();

    fireEvent.click(screen.getByRole("radio", { name: /4/ }));
    submitRatingForm();

    await waitFor(() =>
      expect(h.escrow.submitRating).toHaveBeenCalledWith(7n, FREELANCER, 4),
    );
    await screen.findByText(/your rating was submitted/i);
    // The form is gone once the wallet has rated.
    expect(screen.queryByRole("button", { name: "Submit rating" })).toBeNull();

    const profile = screen.getByRole("link", { name: /View reputation/ });
    expect(profile.getAttribute("href")).toBe(`/profile/${FREELANCER}`);
    const tx = screen.getByRole("link", { name: /HASH/ });
    expect(tx.getAttribute("href")).toBe("https://stellar.expert/tx/HASH");
  });

  it("lets the freelancer rate the client", async () => {
    h.wallet.publicKey = FREELANCER;
    await renderCompleted();

    fireEvent.click(screen.getByRole("radio", { name: /5/ }));
    submitRatingForm();

    await waitFor(() => expect(h.escrow.submitRating).toHaveBeenCalledWith(7n, CLIENT, 5));
  });

  it("persists the optional comment off-chain after the rating lands", async () => {
    h.fetchJobs.mockResolvedValue([
      { id: "job-1", escrowId: 7, title: "t", status: "COMPLETED", totalAmount: 1 },
    ]);
    await renderCompleted();

    fireEvent.click(screen.getByRole("radio", { name: /5/ }));
    fireEvent.change(screen.getByLabelText(/Comment/), {
      target: { value: "great work" },
    });
    submitRatingForm();

    await waitFor(() =>
      expect(h.recordRating).toHaveBeenCalledWith(
        { jobId: "job-1", rateeAddress: FREELANCER, score: 5, comment: "great work" },
        "jwt-1",
      ),
    );
  });

  it("hides the form and explains when this wallet has already rated", async () => {
    h.escrow.lastFailure = { kind: "rate", code: 5 };
    render(<JobDetail />);

    await screen.findByText(/already rated this job/i);
    expect(screen.queryByRole("button", { name: "Submit rating" })).toBeNull();
  });

  it("does not offer a rating before the job completes", async () => {
    h.escrow.getEscrow.mockResolvedValue({ ...COMPLETED, status: "Active" });
    render(<JobDetail />);

    await screen.findByText("Milestones");
    expect(screen.queryByRole("button", { name: "Submit rating" })).toBeNull();
  });

  it("does not offer a rating to a wallet that is not a participant", async () => {
    h.wallet.publicKey = "GSTRANGER";
    render(<JobDetail />);

    await screen.findByText("Milestones");
    expect(screen.queryByRole("button", { name: "Submit rating" })).toBeNull();
  });
});

describe("JobDetail dispute timelock", () => {
  it("disables the reclaim before the deadline and shows the time remaining", async () => {
    h.escrow.getEscrow.mockResolvedValue(DISPUTED);
    h.escrow.getDisputeDeadline.mockResolvedValue(BigInt(nowSeconds() + 3 * 86_400));

    render(<JobDetail />);

    const button = await screen.findByRole("button", { name: "Reclaim after timeout" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Reclaimable only after/i)).toBeTruthy();
    expect(screen.getByText(/left\)/i)).toBeTruthy();
    expect(h.escrow.reclaimDisputed).not.toHaveBeenCalled();
  });

  it("enables the reclaim for the client once the deadline passes and submits it", async () => {
    h.escrow.getEscrow.mockResolvedValue(DISPUTED);
    h.escrow.getDisputeDeadline.mockResolvedValue(BigInt(nowSeconds() - 10));

    render(<JobDetail />);

    const button = await screen.findByRole("button", { name: "Reclaim after timeout" });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByText(/timelock has passed/i)).toBeTruthy();

    fireEvent.click(button);
    fireEvent.click(screen.getByRole("button", { name: "Confirm Reclaim" }));

    await waitFor(() => expect(h.escrow.reclaimDisputed).toHaveBeenCalledWith(7n));
    // The transaction is linked on the explorer like every other write.
    const tx = await screen.findByRole("link", { name: /RECLAIM/ });
    expect(tx.getAttribute("href")).toBe("https://stellar.expert/tx/RECLAIMHASH");
  });

  it("shows the frozen notice but no reclaim action to a non-client", async () => {
    h.wallet.publicKey = FREELANCER;
    h.escrow.getEscrow.mockResolvedValue(DISPUTED);
    h.escrow.getDisputeDeadline.mockResolvedValue(BigInt(nowSeconds() - 10));

    render(<JobDetail />);

    await screen.findByText(/frozen pending arbitration/i);
    expect(screen.queryByRole("button", { name: "Reclaim after timeout" })).toBeNull();
  });
});

describe("JobDetail per-milestone reclaim (#402)", () => {
  /** Two funded milestones: the first overdue, the second still current. */
  const twoMilestones = {
    ...ACTIVE,
    milestones: [
      {
        amount: 10_000_000n,
        released: false,
        released_amount: 0n,
        deadline: BigInt(nowSeconds() - 60),
      },
      {
        amount: 10_000_000n,
        released: false,
        released_amount: 0n,
        deadline: BigInt(nowSeconds() + 86_400),
      },
    ],
  };

  it("shows a reclaim button for the client on an overdue milestone", async () => {
    h.escrow.getEscrow.mockResolvedValue(twoMilestones);
    h.wallet.publicKey = CLIENT;
    render(<JobDetail />);

    await screen.findByRole("button", { name: "Reclaim milestone" });
  });

  it("does not offer reclaim while the milestone deadline is still ahead", async () => {
    h.escrow.getEscrow.mockResolvedValue(ACTIVE);
    h.wallet.publicKey = CLIENT;
    render(<JobDetail />);

    await screen.findByText("Milestones");
    expect(screen.queryByRole("button", { name: "Reclaim milestone" })).toBeNull();
  });

  it("does not offer reclaim to the freelancer", async () => {
    h.escrow.getEscrow.mockResolvedValue(twoMilestones);
    h.wallet.publicKey = FREELANCER;
    render(<JobDetail />);

    await screen.findByText("Milestones");
    expect(screen.queryByRole("button", { name: "Reclaim milestone" })).toBeNull();
  });

  it("does not offer reclaim on a milestone that is already released", async () => {
    h.escrow.getEscrow.mockResolvedValue({
      ...twoMilestones,
      milestones: [
        {
          amount: 10_000_000n,
          released: true,
          released_amount: 10_000_000n,
          deadline: BigInt(nowSeconds() - 60),
        },
      ],
    });
    h.wallet.publicKey = CLIENT;
    render(<JobDetail />);

    await screen.findByText("Milestones");
    expect(screen.queryByRole("button", { name: "Reclaim milestone" })).toBeNull();
  });

  it("confirms before submitting escrow.reclaim_milestone", async () => {
    h.escrow.getEscrow.mockResolvedValue(twoMilestones);
    h.wallet.publicKey = CLIENT;
    render(<JobDetail />);

    fireEvent.click(await screen.findByRole("button", { name: "Reclaim milestone" }));
    // Nothing is submitted until the confirmation modal is accepted.
    expect(h.escrow.reclaimMilestone).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Confirm Milestone Reclaim" }));

    await waitFor(() => expect(h.escrow.reclaimMilestone).toHaveBeenCalledWith(7n, 0));
    const tx = await screen.findByRole("link", { name: /RECLAIMMILES/ });
    expect(tx.getAttribute("href")).toBe(
      "https://stellar.expert/tx/RECLAIMMILESTONEHASH",
    );
  });
});

describe("JobDetail unfunded cancellation (#402)", () => {
  /** An escrow that was created but never funded. */
  const CREATED = {
    ...COMPLETED,
    status: "Created",
    milestones: [
      { amount: 20_000_000n, released: false, released_amount: 0n, deadline: 0n },
    ],
  };

  it("offers the client a cancel action on an unfunded escrow", async () => {
    h.escrow.getEscrow.mockResolvedValue(CREATED);
    h.wallet.publicKey = CLIENT;
    render(<JobDetail />);

    await screen.findByRole("button", { name: "Cancel escrow" });
  });

  it("does not offer cancellation to the freelancer", async () => {
    h.escrow.getEscrow.mockResolvedValue(CREATED);
    h.wallet.publicKey = FREELANCER;
    render(<JobDetail />);

    await screen.findByText("Milestones");
    expect(screen.queryByRole("button", { name: "Cancel escrow" })).toBeNull();
  });

  it("does not offer cancellation once the escrow is funded", async () => {
    h.escrow.getEscrow.mockResolvedValue(ACTIVE);
    h.wallet.publicKey = CLIENT;
    render(<JobDetail />);

    await screen.findByText("Milestones");
    expect(screen.queryByRole("button", { name: "Cancel escrow" })).toBeNull();
  });

  it("confirms before submitting escrow.cancel and then refreshes the escrow", async () => {
    h.escrow.getEscrow.mockResolvedValue(CREATED);
    h.wallet.publicKey = CLIENT;
    render(<JobDetail />);

    fireEvent.click(await screen.findByRole("button", { name: "Cancel escrow" }));
    expect(h.escrow.cancelEscrow).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Confirm Cancellation" }));

    await waitFor(() => expect(h.escrow.cancelEscrow).toHaveBeenCalledWith(7n));
    const tx = await screen.findByRole("link", { name: /CANCELEX/ });
    expect(tx.getAttribute("href")).toBe("https://stellar.expert/tx/CANCELEXHASH");
  });
});

describe("JobDetail expired escrow reclaim (#82)", () => {
  /** An Active escrow whose expiry has passed. */
  const expired = {
    ...ACTIVE,
    expiry: BigInt(nowSeconds() - 3600), // expired 1 hour ago
  };

  it("shows a reclaim button for the client on an expired active escrow", async () => {
    h.escrow.getEscrow.mockResolvedValue(expired);
    h.wallet.publicKey = CLIENT;
    render(<JobDetail />);

    await screen.findByRole("button", { name: /Reclaim expired escrow/i });
  });

  it("does not show a reclaim button for a non-client on an expired escrow", async () => {
    h.escrow.getEscrow.mockResolvedValue(expired);
    h.wallet.publicKey = FREELANCER;
    render(<JobDetail />);

    await screen.findByText("Milestones");
    expect(screen.queryByRole("button", { name: /Reclaim expired escrow/i })).toBeNull();
  });

  it("does not show a reclaim button for an active escrow that has not expired", async () => {
    h.escrow.getEscrow.mockResolvedValue(ACTIVE);
    h.wallet.publicKey = CLIENT;
    render(<JobDetail />);

    await screen.findByText("Milestones");
    expect(screen.queryByRole("button", { name: /Reclaim expired escrow/i })).toBeNull();
  });

  it("submits reclaim_expired when the client clicks the button", async () => {
    h.escrow.getEscrow.mockResolvedValue(expired);
    h.wallet.publicKey = CLIENT;
    render(<JobDetail />);

    const button = await screen.findByRole("button", { name: /Reclaim expired escrow/i });
    fireEvent.click(button);
    fireEvent.click(screen.getByRole("button", { name: "Confirm Expired Reclaim" }));

    await waitFor(() => expect(h.escrow.reclaimExpired).toHaveBeenCalledWith(7n));
    const tx = await screen.findByRole("link", { name: /RECLAIMEXPIR/ });
    expect(tx.getAttribute("href")).toBe("https://stellar.expert/tx/RECLAIMEXPIREDHASH");
  });

  it("disables the reclaim button while a reclaim is in flight", async () => {
    h.escrow.getEscrow.mockResolvedValue(expired);
    // Simulate a pending reclaim by making isPending return true for reclaim:7
    h.escrow.isPending.mockReturnValue(true);
    h.wallet.publicKey = CLIENT;
    render(<JobDetail />);

    // The button shows "Reclaiming…" while pending, so search for that.
    const button = await screen.findByRole("button", { name: /Reclaiming/i }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });

  it("does not show a reclaim button for a non-active escrow", async () => {
    h.escrow.getEscrow.mockResolvedValue(COMPLETED);
    h.wallet.publicKey = CLIENT;
    render(<JobDetail />);

    await screen.findByText("Milestones");
    expect(screen.queryByRole("button", { name: /Reclaim expired escrow/i })).toBeNull();
  });
});

describe("JobDetail receipt link (#77)", () => {
  it("links to the escrow's printable receipt", async () => {
    render(<JobDetail />);

    const link = await screen.findByRole("link", { name: "View receipt" });
    expect(link.getAttribute("href")).toBe("/jobs/7/receipt");
  });
});

describe("JobDetail milestone deadlines (#74)", () => {
  /** An Active escrow whose only milestone has the given deadline. */
  const activeWithDeadline = (deadline: bigint) => ({
    ...ACTIVE,
    milestones: [
      { amount: 20_000_000n, released: false, released_amount: 0n, deadline },
    ],
  });

  it("flags an unreleased milestone whose deadline has passed", async () => {
    h.escrow.getEscrow.mockResolvedValue(activeWithDeadline(BigInt(nowSeconds() - 60)));
    render(<JobDetail />);

    // The reminder is visible where the work is released, not only on the
    // Dashboard panel.
    expect(await screen.findByText(/\(overdue\)/)).toBeTruthy();
  });

  it("shows the time left on a deadline still ahead", async () => {
    h.escrow.getEscrow.mockResolvedValue(activeWithDeadline(BigInt(nowSeconds() + 4 * 3_600)));
    render(<JobDetail />);

    expect(await screen.findByText(/left\)/)).toBeTruthy();
    expect(screen.queryByText(/\(overdue\)/)).toBeNull();
  });
});

describe("JobDetail opening a dispute", () => {
  const REASON = "The final milestone was never delivered";

  /** Render an Active escrow and wait for the dispute form. */
  async function renderActive(): Promise<void> {
    h.escrow.getEscrow.mockResolvedValue(ACTIVE);
    render(<JobDetail />);
    await screen.findByRole("button", { name: "Open dispute" });
  }

  function disputeForm(): HTMLFormElement {
    const form = screen.getByRole("button", { name: "Open dispute" }).closest("form");
    if (!form) throw new Error("dispute form not found");
    return form;
  }

  it("withholds the action until the reason is one the panel can act on", async () => {
    await renderActive();

    const submit = screen.getByRole("button", { name: "Open dispute" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    // Submitting anyway must not freeze the escrow: the handler re-checks, so a
    // form that bypassed the button (or a future refactor of it) cannot raise a
    // dispute with a reason too short for the API to accept.
    fireEvent.change(screen.getByLabelText(/Reason for the dispute/), {
      target: { value: "too short" },
    });
    fireEvent.submit(disputeForm());
    expect(h.escrow.openDispute).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/Reason for the dispute/), {
      target: { value: REASON },
    });
    expect((screen.getByRole("button", { name: "Open dispute" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("freezes the escrow, raises the dispute, then records the reason and the id", async () => {
    h.fetchJobs.mockResolvedValue([
      { id: "job-1", escrowId: 7, title: "t", status: "ACTIVE", totalAmount: 1 },
    ]);
    await renderActive();

    fireEvent.change(screen.getByLabelText(/Reason for the dispute/), {
      target: { value: REASON },
    });
    fireEvent.submit(disputeForm());

    // One user action, two contract calls: open_dispute freezes the escrow and
    // raise mints the dispute the panel rules on (#86).
    await waitFor(() =>
      expect(h.escrow.openDispute).toHaveBeenCalledWith(7n, REASON, expect.any(Object)),
    );
    // The reason and the returned id land on the same off-chain row.
    await waitFor(() =>
      expect(h.createDispute).toHaveBeenCalledWith(
        { jobId: "job-1", reason: REASON, txHash: "DISPUTEHASH" },
        "jwt-1",
      ),
    );
    await waitFor(() =>
      expect(h.linkDisputeId).toHaveBeenCalledWith(
        "dispute-1",
        3n,
        "jwt-1",
        "DISPUTEHASH",
      ),
    );

    const tx = await screen.findByRole("link", { name: /DISPUTEHASH/ });
    expect(tx.getAttribute("href")).toBe("https://stellar.expert/tx/DISPUTEHASH");
  });

  it("says the dispute is on-chain when the off-chain record could not be saved", async () => {
    h.fetchJobs.mockResolvedValue([
      { id: "job-1", escrowId: 7, title: "t", status: "ACTIVE", totalAmount: 1 },
    ]);
    h.createDispute.mockRejectedValue(new Error("Could not record the dispute (HTTP 500)"));
    await renderActive();

    fireEvent.change(screen.getByLabelText(/Reason for the dispute/), {
      target: { value: REASON },
    });
    fireEvent.submit(disputeForm());

    // The money is already frozen, so the failure must not read as "nothing
    // happened" — only as "the reason was not stored".
    await screen.findByText(/dispute is on-chain, but its record was not saved/i);
    await screen.findByRole("link", { name: /DISPUTEHASH/ });
  });

  it("still records the dispute when the job has no off-chain record yet", async () => {
    // `findJobIdByEscrow` returns null: the API has no row to attach to, and the
    // on-chain dispute is unaffected.
    h.fetchJobs.mockResolvedValue([]);
    await renderActive();

    fireEvent.change(screen.getByLabelText(/Reason for the dispute/), {
      target: { value: REASON },
    });
    fireEvent.submit(disputeForm());

    await waitFor(() =>
      expect(h.escrow.openDispute).toHaveBeenCalledWith(7n, REASON, expect.any(Object)),
    );
    expect(h.createDispute).not.toHaveBeenCalled();
    await screen.findByText(/no off-chain record, so the reason was not stored/i);
  });

});

describe("JobDetail dispute evidence (Issue #78)", () => {
  it("shows the evidence section to a participant on a disputed job", async () => {
    h.wallet.publicKey = CLIENT;
    h.escrow.getEscrow.mockResolvedValue(DISPUTED);
    h.fetchJobs.mockResolvedValue([{ id: "job-1", escrowId: 7 }]);
    h.fetchJob.mockResolvedValue({
      id: "job-1",
      disputes: [{ id: "dispute-1", status: "RAISED", reason: "x" }],
    });

    render(<JobDetail />);

    expect(await screen.findByRole("heading", { name: "Dispute evidence" })).toBeTruthy();
    expect(await screen.findByText("No evidence submitted yet.")).toBeTruthy();
    expect(h.fetchDisputeEvidence).toHaveBeenCalledWith("dispute-1", "jwt-1");
  });
});

describe("Milestone Deliverables (Issue #65)", () => {
  beforeEach(() => {
    h.fetchJobs.mockReset();
    h.fetchJob.mockReset();
    h.uploadJobMilestoneDeliverable.mockReset();
    h.wallet.publicKey = CLIENT;
  });

  it("displays deliverables for client to review before releasing", async () => {
    h.escrow.getEscrow.mockResolvedValue(ACTIVE);
    h.fetchJobs.mockResolvedValue([{ id: "job-1", escrowId: 7 }]);
    h.fetchJob.mockResolvedValue({
      id: "job-1",
      milestones: [
        {
          id: "m-1",
          index: 0,
          deliverables: [
            {
              id: "d-1",
              milestoneId: "m-1",
              fileName: "final_design.pdf",
              fileUrl: "https://example.com/final_design.pdf",
              fileSize: 20480,
              description: "Final PDF export",
            },
          ],
        },
      ],
    });

    render(<JobDetail />);

    expect(await screen.findByText("final_design.pdf")).toBeTruthy();
    expect(screen.getByText(/20.0 KB/)).toBeTruthy();
    expect(screen.getByText(/Final PDF export/)).toBeTruthy();
    // Client sees the Release button available
    expect(screen.getByRole("button", { name: "Release" })).toBeTruthy();
  });

  it("shows Attach Deliverable action for the freelancer", async () => {
    h.wallet.publicKey = FREELANCER;
    h.escrow.getEscrow.mockResolvedValue(ACTIVE);
    h.fetchJobs.mockResolvedValue([{ id: "job-1", escrowId: 7 }]);

    render(<JobDetail />);

    const attachBtn = await screen.findByRole("button", { name: "Attach Deliverable" });
    expect(attachBtn).toBeTruthy();

    fireEvent.click(attachBtn);
    expect(screen.getByText("Select File")).toBeTruthy();
  });
});

describe("JobDetail direct by-escrow lookup (Issue #252)", () => {
  it("resolves job ID via direct fetchJobByEscrow and does not call fetchJobs", async () => {
    h.wallet.publicKey = CLIENT;
    h.escrow.getEscrow.mockResolvedValue(ACTIVE);
    h.fetchJobs.mockClear();
    h.fetchJobByEscrow.mockClear();
    h.fetchJobByEscrow.mockResolvedValue({ id: "job-by-escrow-7", escrowId: 7 });

    render(<JobDetail />);

    await waitFor(() => {
      expect(h.fetchJobByEscrow).toHaveBeenCalledWith(7n);
    });
    // Verifies the redundant dual 100-item fetchJobs calls are eliminated
    expect(h.fetchJobs).not.toHaveBeenCalled();
  });
});

describe("JobDetail partial milestone release (Issue #256)", () => {
  it("renders progress bar and 'Release Partial' button for active escrow", async () => {
    h.wallet.publicKey = CLIENT;
    h.escrow.getEscrow.mockResolvedValue({
      ...ACTIVE,
      milestones: [
        { amount: 20_000_000n, released: false, released_amount: 5_000_000n, deadline: 0n },
      ],
    });

    render(<JobDetail />);

    const partialBtn = await screen.findByRole("button", { name: "Release Partial" });
    expect(partialBtn).toBeTruthy();

    const progressBar = screen.getByRole("progressbar", { name: "Milestone 1 release progress" });
    expect(progressBar).toBeTruthy();
    expect(progressBar.getAttribute("value")).toBe("5000000");
    expect(progressBar.getAttribute("max")).toBe("20000000");
    expect(screen.getByText(/25% released/)).toBeTruthy();
  });

  it("toggles partial input form and enforces max amount validation", async () => {
    h.wallet.publicKey = CLIENT;
    h.escrow.getEscrow.mockResolvedValue({
      ...ACTIVE,
      milestones: [
        { amount: 20_000_000n, released: false, released_amount: 5_000_000n, deadline: 0n },
      ],
    });

    render(<JobDetail />);

    const partialBtn = await screen.findByRole("button", { name: "Release Partial" });
    fireEvent.click(partialBtn);

    const input = screen.getByLabelText(/Release Partial Amount/);
    expect(input).toBeTruthy();

    // Remaining is 1.5 (15_000_000 stroops = 1.5 tokens). Entering 2.0 should trigger error
    fireEvent.change(input, { target: { value: "2.0" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm Partial Release" }));

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText(/Amount cannot exceed remaining balance/)).toBeTruthy();
    expect(h.escrow.releasePartial).not.toHaveBeenCalled();
  });

  it("submits partial release when valid amount is entered", async () => {
    h.wallet.publicKey = CLIENT;
    h.escrow.releasePartial.mockResolvedValueOnce({ hash: "PARTIALHASH", result: undefined });
    h.escrow.getEscrow.mockResolvedValue({
      ...ACTIVE,
      milestones: [
        { amount: 20_000_000n, released: false, released_amount: 5_000_000n, deadline: 0n },
      ],
    });

    render(<JobDetail />);

    const partialBtn = await screen.findByRole("button", { name: "Release Partial" });
    fireEvent.click(partialBtn);

    const input = screen.getByLabelText(/Release Partial Amount/);
    fireEvent.change(input, { target: { value: "0.5" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm Partial Release" }));

    await waitFor(() => {
      expect(h.escrow.releasePartial).toHaveBeenCalledWith(7n, 0, 5_000_000n);
    });
  });

  describe("JobDetail Multi-Arbitrator Voting & Resolution (Issue #257)", () => {
    it("displays panel members, voting progress indicator and threshold", async () => {
      h.escrow.getEscrow.mockResolvedValue(DISPUTED);
      h.escrow.getArbitrators.mockResolvedValue([
        "GARB11111111111111111111111111111111111111111111111111111111",
        "GARB22222222222222222222222222222222222222222222222222222222",
      ]);
      h.escrow.getDisputeThreshold.mockResolvedValue(2);

      render(<JobDetail />);

      expect(await screen.findByRole("heading", { name: "Multi-Arbitrator Panel & Voting Progress" })).toBeTruthy();
      expect(screen.getByText(/2 of 2 panel members required/)).toBeTruthy();
      expect(screen.getByText(/Panel Arbitrators \(2\)/)).toBeTruthy();
    });

    it("displays resolution confirmation once threshold is reached", async () => {
      h.escrow.getEscrow.mockResolvedValue(DISPUTED);
      h.escrow.getArbitrators.mockResolvedValue(["GARB11111111111111111111111111111111111111111111111111111111"]);
      h.escrow.getDisputeThreshold.mockResolvedValue(1);
      h.escrow.getDisputeRecord.mockResolvedValue({
        escrow_id: 7n,
        escrow_contract: "ESCROW",
        raised_by: "GCLIENT",
        reason: "work incomplete",
        status: "Resolved",
        raised_at: 1000n,
        client_share: 50n,
        freelancer_share: 50n,
      });
      h.fetchJobByEscrow.mockResolvedValue({
        id: "job-1",
        disputes: [{ id: "dispute-1", onChainId: "1", status: "RESOLVED" }],
      });
      h.fetchDisputeApprovals.mockResolvedValue({
        disputeId: "dispute-1",
        onChainId: "1",
        panelVersion: 1,
        threshold: 1,
        panel: ["GARB11111111111111111111111111111111111111111111111111111111"],
        approvals: [
          {
            id: "appr-1",
            panelVersion: 1,
            arbitrator: "GARB11111111111111111111111111111111111111111111111111111111",
            clientShare: "50",
            freelancerShare: "50",
            txHash: "TXHASH",
            ledger: 42,
            eventId: "evt-1",
            approvedAt: "2026-01-02T00:00:00.000Z",
            validForActivePanel: true,
          },
        ],
      });

      render(<JobDetail />);

      expect(
        await screen.findByText(/Dispute resolution confirmed on-chain with 1 recorded approval for the active panel\./),
      ).toBeTruthy();
      expect(await screen.findByText("Recorded Approvals")).toBeTruthy();
      expect(screen.getByText("Active panel")).toBeTruthy();
    });

    it("allows a logged-in panel arbitrator to view split proposal and cast vote", async () => {
      const ARBITRATOR = "GARBITRATOR1111111111111111111111111111111111111111111111111111";
      h.wallet.publicKey = ARBITRATOR;
      h.escrow.getEscrow.mockResolvedValue(DISPUTED);
      h.escrow.getArbitrators.mockResolvedValue([
        ARBITRATOR,
        "GARB22222222222222222222222222222222222222222222222222222222",
      ]);
      h.escrow.getDisputeThreshold.mockResolvedValue(2);
      h.escrow.getDisputeRecord.mockResolvedValue({
        escrow_id: 7n,
        escrow_contract: "ESCROW",
        raised_by: "GCLIENT",
        reason: "work incomplete",
        status: "UnderReview",
        raised_at: 1000n,
        client_share: 0n,
        freelancer_share: 0n,
      });
      h.fetchJobByEscrow.mockResolvedValue({
        id: "job-1",
        disputes: [{ id: "dispute-1", onChainId: "1", status: "UNDER_REVIEW" }],
      });

      render(<JobDetail />);

      expect(await screen.findByRole("button", { name: "Approve Split" })).toBeTruthy();
      expect(screen.getByText("You (Arbitrator)")).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Approve Split" }));

      await waitFor(() => {
        expect(h.escrow.approveDisputeSplit).toHaveBeenCalled();
      });
    });
  });
});

const ARBITRATOR = "GARB1";

function disputeRecordData(overrides: Record<string, unknown> = {}) {
  return {
    escrow_id: 7n,
    escrow_contract: "ESCROW",
    raised_by: CLIENT,
    reason: "The milestone was never delivered",
    status: "UnderReview",
    raised_at: 1000n,
    client_share: 0n,
    freelancer_share: 0n,
    ...overrides,
  };
}

function linkedDisputeJob(overrides: Record<string, unknown> = {}) {
  return { id: "job-1", escrowId: 7, disputes: [{ id: "dispute-1", status: "UNDER_REVIEW", ...overrides }] };
}

describe("JobDetail dispute ID linking (#511)", () => {
  it("never substitutes the escrow id when onChainId is null, and disables voting", async () => {
    h.wallet.publicKey = ARBITRATOR;
    h.escrow.getEscrow.mockResolvedValue(DISPUTED);
    h.fetchJobs.mockResolvedValue([linkedDisputeJob({ onChainId: null, status: "RAISED" })]);

    render(<JobDetail />);

    expect(await screen.findByText(/Dispute linking pending/i)).toBeTruthy();
    expect(h.escrow.getDisputeRecord).not.toHaveBeenCalled();
    expect(h.escrow.getDisputeRecord).not.toHaveBeenCalledWith(7n);
    const approve = screen.getByRole("button", { name: "Approve Split" }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    fireEvent.click(approve);
    expect(h.escrow.approveDisputeSplit).not.toHaveBeenCalled();
    expect(h.escrow.resolveDispute).not.toHaveBeenCalled();
  });

  it("treats onChainDisputeId 0 as a valid independent ID", async () => {
    h.wallet.publicKey = ARBITRATOR;
    h.escrow.getEscrow.mockResolvedValue(DISPUTED);
    h.escrow.getDisputeRecord.mockResolvedValue(disputeRecordData());
    h.fetchJobs.mockResolvedValue([linkedDisputeJob({ onChainId: 0, status: "UNDER_REVIEW" })]);

    render(<JobDetail />);

    await waitFor(() => expect(h.escrow.getDisputeRecord).toHaveBeenCalledWith(0n));
    expect(h.escrow.getDisputeRecord).not.toHaveBeenCalledWith(7n);
    expect(screen.queryByText(/Dispute linking pending/i)).toBeNull();
  });

  it("queries and approves only with the confirmed on-chain dispute ID", async () => {
    h.wallet.publicKey = ARBITRATOR;
    h.escrow.getEscrow.mockResolvedValue(DISPUTED);
    h.escrow.getDisputeRecord.mockResolvedValue(disputeRecordData({ status: "Raised" }));
    h.fetchJobs.mockResolvedValue([linkedDisputeJob({ onChainId: "3", status: "RAISED" })]);

    render(<JobDetail />);

    await waitFor(() => expect(h.escrow.getDisputeRecord).toHaveBeenCalledWith(3n));
    expect(h.escrow.getDisputeRecord).not.toHaveBeenCalledWith(7n);

    fireEvent.click(screen.getByRole("button", { name: "Approve Split" }));
    await waitFor(() =>
      expect(h.escrow.approveDisputeSplit).toHaveBeenCalledWith(3n, 10_000_000n, 10_000_000n),
    );
    expect(h.escrow.approveDisputeSplit).not.toHaveBeenCalledWith(7n, expect.anything(), expect.anything());
  });

  it("lets a participant sync a missing on-chain dispute id (including 0)", async () => {
    h.wallet.publicKey = CLIENT;
    h.escrow.getEscrow.mockResolvedValue(DISPUTED);
    h.fetchJobs.mockResolvedValue([linkedDisputeJob({ onChainId: null, status: "RAISED" })]);
    h.linkDisputeId.mockResolvedValue({ id: "dispute-1", onChainId: 0, status: "RAISED" });
    h.escrow.getDisputeRecord.mockResolvedValue(disputeRecordData());

    render(<JobDetail />);

    const input = await screen.findByLabelText(/On-chain dispute ID/i);
    fireEvent.change(input, { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Sync dispute ID" }));

    await waitFor(() =>
      expect(h.linkDisputeId).toHaveBeenCalledWith("dispute-1", 0n, "jwt-1"),
    );
    await waitFor(() => expect(h.escrow.getDisputeRecord).toHaveBeenCalledWith(0n));
    expect(h.escrow.getDisputeRecord).not.toHaveBeenCalledWith(7n);
  });

  it("rejects a malformed dispute id in the sync form without calling the API", async () => {
    h.wallet.publicKey = CLIENT;
    h.escrow.getEscrow.mockResolvedValue(DISPUTED);
    h.fetchJobs.mockResolvedValue([linkedDisputeJob({ onChainId: null, status: "RAISED" })]);

    render(<JobDetail />);

    fireEvent.change(await screen.findByLabelText(/On-chain dispute ID/i), {
      target: { value: "-1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sync dispute ID" }));

    expect((await screen.findByRole("alert")).textContent).toMatch(/valid non-negative/);
    expect(h.linkDisputeId).not.toHaveBeenCalled();
  });

  it("does not offer the sync form to a non-participant", async () => {
    h.wallet.publicKey = "GSTRANGER";
    h.escrow.getEscrow.mockResolvedValue(DISPUTED);
    h.fetchJobs.mockResolvedValue([linkedDisputeJob({ onChainId: null, status: "RAISED" })]);

    render(<JobDetail />);

    expect(await screen.findByText(/Only a job participant can sync/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sync dispute ID" })).toBeNull();
  });
});

describe("JobDetail dispute recovery (#509)", () => {
  const REASON = "The final milestone was never delivered";

  async function submitDispute(): Promise<void> {
    fireEvent.change(await screen.findByLabelText(/Reason for the dispute/), {
      target: { value: REASON },
    });
    const form = screen.getByRole("button", { name: "Open dispute" }).closest("form")!;
    fireEvent.submit(form);
  }

  it("resumes at dispute.raise after open_dispute succeeded without reopening", async () => {
    h.wallet.publicKey = CLIENT;
    h.escrow.getEscrow.mockResolvedValue(ACTIVE);
    h.fetchJobs.mockResolvedValue([{ id: "job-1", escrowId: 7, title: "t" }]);
    h.escrow.openDispute.mockImplementation(
      async (
        _escrowId: bigint,
        _reason: string,
        options?: { onOpened?: (p: { openTxHash: string }) => void },
      ) => {
        options?.onOpened?.({ openTxHash: "OPENHASH" });
        return undefined;
      },
    );

    render(<JobDetail />);
    await submitDispute();

    expect(await screen.findByText(/Dispute setup incomplete/i)).toBeTruthy();
    expect(screen.getByText(/has not been raised yet/i)).toBeTruthy();
    const saved = JSON.parse(localStorage.getItem("pending_dispute_recovery")!) as Record<string, unknown>;
    expect(saved.stage).toBe("opened");
    expect(saved.escrowId).toBe("7");
    expect(saved.dbJobId).toBe("job-1");
    expect(saved.openTxHash).toBe("OPENHASH");
    expect(saved.onChainDisputeId).toBeNull();
    expect(h.createDispute).not.toHaveBeenCalled();

    h.escrow.raiseDispute.mockResolvedValue({ hash: "RAISEHASH", disputeId: 3n });
    fireEvent.click(screen.getByRole("button", { name: "Resume dispute setup" }));

    await waitFor(() => expect(h.escrow.raiseDispute).toHaveBeenCalledWith(7n, REASON));
    await waitFor(() => expect(h.createDispute).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(h.linkDisputeId).toHaveBeenCalledWith("dispute-1", 3n, "jwt-1", "RAISEHASH"),
    );
    expect(h.escrow.openDispute).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem("pending_dispute_recovery")).toBeNull();
  });

  it("persists the raised stage and resumes off-chain recording without raising twice", async () => {
    h.wallet.publicKey = CLIENT;
    h.escrow.getEscrow.mockResolvedValue(ACTIVE);
    h.fetchJobs.mockResolvedValue([{ id: "job-1", escrowId: 7, title: "t" }]);
    h.createDispute.mockRejectedValueOnce(new Error("Could not record the dispute (HTTP 500)"));

    render(<JobDetail />);
    await submitDispute();

    await screen.findByText(/dispute is on-chain, but its record was not saved/i);
    const saved = JSON.parse(localStorage.getItem("pending_dispute_recovery")!) as Record<string, unknown>;
    expect(saved.stage).toBe("raised");
    expect(saved.onChainDisputeId).toBe("3");
    expect(saved.offChainDisputeId).toBeNull();
    expect(h.escrow.raiseDispute).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Resume dispute setup" }));
    await waitFor(() =>
      expect(h.linkDisputeId).toHaveBeenCalledWith("dispute-1", 3n, "jwt-1", "DISPUTEHASH"),
    );
    expect(h.escrow.openDispute).toHaveBeenCalledTimes(1);
    expect(h.escrow.raiseDispute).not.toHaveBeenCalled();
    expect(h.createDispute).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem("pending_dispute_recovery")).toBeNull();
  });

  it("resumes only the link after the off-chain dispute was created", async () => {
    h.wallet.publicKey = CLIENT;
    h.escrow.getEscrow.mockResolvedValue(ACTIVE);
    h.fetchJobs.mockResolvedValue([{ id: "job-1", escrowId: 7, title: "t" }]);
    h.linkDisputeId.mockRejectedValueOnce(new Error("Could not sync the dispute id (HTTP 500)"));

    render(<JobDetail />);
    await submitDispute();

    await screen.findByText(/dispute is on-chain, but its record was not saved/i);
    const saved = JSON.parse(localStorage.getItem("pending_dispute_recovery")!) as Record<string, unknown>;
    expect(saved.stage).toBe("recorded");
    expect(saved.offChainDisputeId).toBe("dispute-1");
    expect(saved.onChainDisputeId).toBe("3");
    expect(saved.dbJobId).toBe("job-1");

    h.linkDisputeId.mockResolvedValue(undefined);
    fireEvent.click(screen.getByRole("button", { name: "Resume dispute setup" }));

    await waitFor(() => expect(h.linkDisputeId).toHaveBeenCalledTimes(2));
    expect(h.linkDisputeId).toHaveBeenLastCalledWith(
      "dispute-1",
      3n,
      "jwt-1",
      "DISPUTEHASH",
    );
    expect(h.createDispute).toHaveBeenCalledTimes(1);
    expect(h.escrow.openDispute).toHaveBeenCalledTimes(1);
    expect(h.escrow.raiseDispute).not.toHaveBeenCalled();
    expect(localStorage.getItem("pending_dispute_recovery")).toBeNull();
  });
});

describe("JobDetail dispute finalization (#512)", () => {
  async function renderResolvable(overrides: {
    status?: string;
    onChainId?: string | number | null;
    arbitrators?: string[];
    buttonName?: string;
  } = {}) {
    const status = overrides.status ?? "UnderReview";
    h.wallet.publicKey = ARBITRATOR;
    h.escrow.getEscrow.mockResolvedValue(DISPUTED);
    h.escrow.getArbitrators.mockResolvedValue(overrides.arbitrators ?? [ARBITRATOR, "GARB2"]);
    h.escrow.getDisputeThreshold.mockResolvedValue(2);
    h.escrow.getDisputeRecord.mockResolvedValue(disputeRecordData({ status }));
    h.fetchJobs.mockResolvedValue([
      linkedDisputeJob({
        onChainId: overrides.onChainId === undefined ? "3" : overrides.onChainId,
        status: "UNDER_REVIEW",
      }),
    ]);
    render(<JobDetail />);
    await screen.findByRole("button", { name: overrides.buttonName ?? "Finalize Resolution" });
  }

  it("validates the split with the API, signs arbitrate with the on-chain dispute id, and shows the result", async () => {
    await renderResolvable();

    fireEvent.change(screen.getByLabelText(/Client Share/), { target: { value: "25" } });
    fireEvent.click(screen.getByRole("button", { name: "Finalize Resolution" }));

    await waitFor(() => expect(h.requestDisputeResolve).toHaveBeenCalledTimes(1));
    expect(h.requestDisputeResolve).toHaveBeenCalledWith(
      "dispute-1",
      { clientShare: 0.5, freelancerShare: 1.5 },
      "jwt-1",
    );
    await waitFor(() =>
      expect(h.escrow.resolveDispute).toHaveBeenCalledWith(3n, 5_000_000n, 15_000_000n),
    );
    expect(h.escrow.resolveDispute).not.toHaveBeenCalledWith(7n, expect.anything(), expect.anything());
    expect(await screen.findByText(/Dispute #3 finalized on-chain/i)).toBeTruthy();
    const saved = JSON.parse(localStorage.getItem("dispute_resolution_tx")!) as Record<string, unknown>;
    expect(saved).toMatchObject({
      wallet: ARBITRATOR,
      disputeId: "dispute-1",
      onChainDisputeId: "3",
      txHash: "RESOLVEHASH",
      status: "confirmed",
      clientShare: "0.5",
      freelancerShare: "1.5",
    });
  });

  it("shows an error and does not submit when the API rejects the resolution", async () => {
    h.requestDisputeResolve.mockRejectedValueOnce(
      new Error("Only a configured arbitrator can resolve a dispute"),
    );
    await renderResolvable();

    fireEvent.click(screen.getByRole("button", { name: "Finalize Resolution" }));

    expect(await screen.findByText("Only a configured arbitrator can resolve a dispute")).toBeTruthy();
    expect(h.escrow.resolveDispute).not.toHaveBeenCalled();
    expect(localStorage.getItem("dispute_resolution_tx")).toBeNull();
  });

  it("reports a cancelled or unconfirmed wallet submission", async () => {
    h.escrow.resolveDispute.mockResolvedValueOnce(undefined);
    await renderResolvable();

    fireEvent.click(screen.getByRole("button", { name: "Finalize Resolution" }));

    expect(await screen.findByText(/Dispute resolution was not confirmed/i)).toBeTruthy();
    expect(localStorage.getItem("dispute_resolution_tx")).toBeNull();
  });

  it("disables finalization until a panel approval has moved the dispute to UnderReview", async () => {
    await renderResolvable({ status: "Raised" });

    const button = screen.getByRole("button", { name: "Finalize Resolution" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByTestId("resolve-disabled-reason").textContent).toMatch(
      /At least one panel approval is required/i,
    );
    fireEvent.click(button);
    expect(h.requestDisputeResolve).not.toHaveBeenCalled();
    expect(h.escrow.resolveDispute).not.toHaveBeenCalled();
  });

  it("disables finalization when the dispute has no confirmed on-chain ID", async () => {
    await renderResolvable({ onChainId: null });

    const button = screen.getByRole("button", { name: "Finalize Resolution" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByTestId("resolve-disabled-reason").textContent).toMatch(
      /not linked to a confirmed on-chain dispute ID/i,
    );
    expect(h.escrow.getDisputeRecord).not.toHaveBeenCalledWith(7n);
  });

  it("disables finalization for an already resolved dispute", async () => {
    await renderResolvable({ status: "Resolved" });

    const button = screen.getByRole("button", { name: "Finalize Resolution" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });

  it("blocks a duplicate finalization while the first is pending", async () => {
    h.escrow.isPending.mockReturnValue(true);
    await renderResolvable({ buttonName: "Finalizing…" });

    const button = screen.getByRole("button", { name: "Finalizing…" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    fireEvent.click(button);
    expect(h.escrow.resolveDispute).not.toHaveBeenCalled();
  });

  it("explains that only a panel arbitrator can finalize", async () => {
    h.wallet.publicKey = CLIENT;
    h.escrow.getEscrow.mockResolvedValue(DISPUTED);
    h.escrow.getArbitrators.mockResolvedValue([ARBITRATOR, "GARB2"]);
    h.escrow.getDisputeRecord.mockResolvedValue(disputeRecordData());
    h.fetchJobs.mockResolvedValue([linkedDisputeJob({ onChainId: "3", status: "UNDER_REVIEW" })]);

    render(<JobDetail />);

    expect(await screen.findByText(/Only an arbitrator panel member can finalize/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Finalize Resolution" })).toBeNull();
  });
});

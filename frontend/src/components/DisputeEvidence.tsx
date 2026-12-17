/**
 * DisputeEvidence.tsx
 *
 * Shows the notes and attachments recorded on a dispute and lets a party add
 * more while the dispute is still RAISED — that is, before arbitration begins
 * (issue #78). The API restricts reads to the job's two parties and configured
 * arbitrators; this view is rendered for a participant who has connected a
 * wallet, and the panel reads the same endpoint through its own tooling.
 *
 * Issue #517 additions: the list is cursor-paginated, bounded metadata only
 * (inline data URLs are never returned in the listing), quota usage/limits are
 * shown, and inline attachment bytes are fetched on demand.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useWallet } from "../hooks/wallet-context";
import {
  addDisputeEvidence,
  authenticate,
  fetchDisputeEvidence,
  fetchDisputeEvidenceContent,
  type AddDisputeEvidenceInput,
  type DisputeEvidenceApi,
  type DisputeEvidenceLimits,
  type DisputeEvidenceUsage,
} from "../lib/api";
import { shortAddress } from "../lib/address";
import {
  DISPUTE_EVIDENCE_ACCEPT,
  MAX_DISPUTE_EVIDENCE_BYTES,
  assessEvidenceAttachment,
  readFileAsDataUrl,
  validateEvidenceFile,
} from "../lib/disputeEvidence";
import { formatDate } from "../lib/time";

/** Statuses in which the dispute record is still open for submissions. */
const OPEN_STATUS = "RAISED";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function DisputeEvidence({
  disputeId,
  status,
}: {
  /** Off-chain dispute id (the row the API scopes evidence to). */
  disputeId: string;
  /** The dispute's current status, e.g. `RAISED` or `UNDER_REVIEW`. */
  status: string;
}) {
  const { publicKey, connect, signMessage } = useWallet();
  const [evidence, setEvidence] = useState<DisputeEvidenceApi[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [limits, setLimits] = useState<DisputeEvidenceLimits | null>(null);
  const [usage, setUsage] = useState<DisputeEvidenceUsage | null>(null);
  const [contentUrls, setContentUrls] = useState<Record<string, string>>({});
  const [contentLoading, setContentLoading] = useState<string | null>(null);
  const [contentError, setContentError] = useState<string | null>(null);

  const [note, setNote] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const objectUrls = useRef<string[]>([]);

  const isOpen = status === OPEN_STATUS;

  const load = useCallback(async () => {
    if (!publicKey) return;
    setLoadError(null);
    try {
      const token = await authenticate(publicKey, signMessage);
      const raw = await fetchDisputeEvidence(disputeId, token);
      // Tolerate the legacy bare-array response while the paginated envelope
      // is the canonical shape.
      const page = Array.isArray(raw)
        ? {
            evidence: raw,
            pageInfo: { limit: raw.length, hasMore: false, nextCursor: null },
            limits: limits ?? {
              maxItems: 30,
              maxBytesPerItem: MAX_DISPUTE_EVIDENCE_BYTES,
              maxTotalBytes: 20 * 1024 * 1024,
            },
            usage: usage ?? { items: raw.length, totalBytes: 0 },
          }
        : raw;
      setEvidence(page.evidence);
      setNextCursor(page.pageInfo.nextCursor);
      setLimits(page.limits);
      setUsage(page.usage);
    } catch (err) {
      setLoadError(
        err instanceof Error ? err.message : "Could not load dispute evidence",
      );
    }
  }, [disputeId, publicKey, signMessage]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(
    () => () => {
      for (const url of objectUrls.current) URL.revokeObjectURL(url);
      objectUrls.current = [];
    },
    [],
  );

  async function handleLoadMore() {
    if (!publicKey || !nextCursor) return;
    setLoadingMore(true);
    setLoadError(null);
    try {
      const token = await authenticate(publicKey, signMessage);
      const raw = await fetchDisputeEvidence(disputeId, token, { cursor: nextCursor });
      const page = Array.isArray(raw)
        ? {
            evidence: raw,
            pageInfo: { limit: raw.length, hasMore: false, nextCursor: null },
            limits: limits ?? {
              maxItems: 30,
              maxBytesPerItem: MAX_DISPUTE_EVIDENCE_BYTES,
              maxTotalBytes: 20 * 1024 * 1024,
            },
            usage: usage ?? { items: raw.length, totalBytes: 0 },
          }
        : raw;
      setEvidence((prev) => [...(prev ?? []), ...page.evidence]);
      setNextCursor(page.pageInfo.nextCursor);
      setLimits(page.limits);
      setUsage(page.usage);
    } catch (err) {
      setLoadError(
        err instanceof Error ? err.message : "Could not load more dispute evidence",
      );
    } finally {
      setLoadingMore(false);
    }
  }

  async function handleLoadContent(entry: DisputeEvidenceApi) {
    if (!publicKey) return;
    setContentError(null);
    setContentLoading(entry.id);
    try {
      const token = await authenticate(publicKey, signMessage);
      const blob = await fetchDisputeEvidenceContent(disputeId, entry.id, token);
      const url = URL.createObjectURL(blob);
      objectUrls.current.push(url);
      setContentUrls((prev) => ({ ...prev, [entry.id]: url }));
    } catch (err) {
      setContentError(
        err instanceof Error ? err.message : "Could not load attachment content",
      );
    } finally {
      setContentLoading(null);
    }
  }

  function handleFileChange(selected: File | null) {
    setSubmitError(null);
    setFileError(null);
    if (!selected) {
      setFile(null);
      return;
    }
    const checked = validateEvidenceFile(selected);
    if (!checked.ok) {
      setFile(null);
      if (fileInput.current) fileInput.current.value = "";
      setFileError(checked.message);
      return;
    }
    if (selected.size > MAX_DISPUTE_EVIDENCE_BYTES) {
      setFile(null);
      if (fileInput.current) fileInput.current.value = "";
      setFileError("Attachments must be 2 MB or smaller.");
      return;
    }
    setFile(selected);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!publicKey) {
      await connect();
      return;
    }
    const text = note.trim();
    if (!text && !file) {
      setSubmitError("Add a note or choose a file.");
      return;
    }

    setSubmitting(true);
    setSubmitError(null);
    try {
      const token = await authenticate(publicKey, signMessage);

      const input: AddDisputeEvidenceInput = {};
      if (text) input.note = text;
      if (file) {
        const checked = validateEvidenceFile(file);
        if (!checked.ok) {
          throw new Error(checked.message);
        }
        if (file.size > MAX_DISPUTE_EVIDENCE_BYTES) {
          throw new Error("Attachments must be 2 MB or smaller.");
        }
        input.fileName = file.name;
        input.fileUrl = await readFileAsDataUrl(file, checked.fileType);
        input.fileSize = file.size;
        input.fileType = checked.fileType;
      }

      const result = await addDisputeEvidence(disputeId, input, token);
      setEvidence((prev) => [...(prev ?? []), result.evidence]);
      setUsage(result.usage);
      setLimits(result.limits);
      setNote("");
      setFile(null);
      if (fileInput.current) fileInput.current.value = "";
    } catch (err) {
      setSubmitError(
        err instanceof Error ? err.message : "Could not submit the evidence",
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section aria-labelledby="dispute-evidence-heading" className="dispute-evidence">
      <h2 id="dispute-evidence-heading">Dispute evidence</h2>
      <p className="muted">
        Notes and files the client and freelancer submitted. Visible to both
        parties and the arbitration panel.
      </p>

      {!publicKey ? (
        <p>
          <button type="button" onClick={() => void connect()}>
            Connect a wallet
          </button>{" "}
          to view or add evidence.
        </p>
      ) : (
        <>
          {evidence === null && !loadError && (
            <p role="status" className="muted">
              Loading evidence…
            </p>
          )}
          {loadError && (
            <p role="alert" className="alert alert-error">
              {loadError}
            </p>
          )}
          {limits && usage && (
            <p className="muted" data-testid="evidence-quota">
              Evidence quota: {usage.items} / {limits.maxItems} items ·{" "}
              {formatBytes(usage.totalBytes)} / {formatBytes(limits.maxTotalBytes)} used
              (max {formatBytes(limits.maxBytesPerItem)} per attachment). Evidence is
              immutable once arbitration starts.
            </p>
          )}
          {evidence !== null && evidence.length === 0 && (
            <p className="muted">No evidence submitted yet.</p>
          )}
          {evidence !== null && evidence.length > 0 && (
            <ul className="evidence-list">
              {evidence.map((entry) => (
                <li key={entry.id}>
                  <p className="muted">
                    <strong>{entry.author?.displayName ?? "Party"}</strong>{" "}
                    <code title={entry.author?.stellarAddress}>
                      {shortAddress(entry.author?.stellarAddress ?? "")}
                    </code>{" "}
                    · <time dateTime={entry.createdAt}>{formatDate(entry.createdAt)}</time>
                  </p>
                  {entry.note && <p>{entry.note}</p>}
                  {entry.fileName && entry.hasInlineContent && !entry.fileUrl && (
                    <p>
                      {contentUrls[entry.id] ? (
                        <a href={contentUrls[entry.id]} download={entry.fileName}>
                          {entry.fileName}
                        </a>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void handleLoadContent(entry)}
                          disabled={contentLoading === entry.id}
                          aria-busy={contentLoading === entry.id}
                        >
                          {contentLoading === entry.id
                            ? `Loading ${entry.fileName}…`
                            : `Load ${entry.fileName}`}
                        </button>
                      )}
                    </p>
                  )}
                  {entry.fileName && entry.fileUrl && (() => {
                    const attachment = assessEvidenceAttachment(entry);
                    const sizeNote = entry.fileSize
                      ? ` (${Math.ceil(entry.fileSize / 1024)} KB)`
                      : "";
                    if (attachment.kind === "unsafe") {
                      return (
                        <p>
                          <span title={attachment.reason}>
                            {entry.fileName} (attachment unavailable: {attachment.reason})
                          </span>
                          {sizeNote}
                        </p>
                      );
                    }
                    if (attachment.kind === "inline") {
                      return (
                        <p>
                          <a href={attachment.href} download={attachment.download}>
                            {entry.fileName}
                          </a>
                          {sizeNote}
                        </p>
                      );
                    }
                    return (
                      <p>
                        <a
                          href={attachment.href}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {entry.fileName}
                        </a>
                        {sizeNote}
                      </p>
                    );
                  })()}
                </li>
              ))}
            </ul>
          )}
          {contentError && (
            <p role="alert" className="alert alert-error">
              {contentError}
            </p>
          )}
          {nextCursor && (
            <p>
              <button
                type="button"
                onClick={() => void handleLoadMore()}
                disabled={loadingMore}
                aria-busy={loadingMore}
              >
                {loadingMore ? "Loading more…" : "Load more evidence"}
              </button>
            </p>
          )}

          {isOpen ? (
            <form onSubmit={handleSubmit}>
              <h3>Add evidence</h3>
              <p>
                <label htmlFor="dispute-evidence-note">
                  Note
                  <textarea
                    id="dispute-evidence-note"
                    className="form-control"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    maxLength={2000}
                    rows={3}
                    placeholder="What should the panel know?"
                  />
                </label>
              </p>
              <p>
                <label htmlFor="dispute-evidence-file">
                  Attachment (optional, max 2 MB; PDF, PNG, JPEG, WebP, or text)
                  <input
                    id="dispute-evidence-file"
                    ref={fileInput}
                    type="file"
                    accept={DISPUTE_EVIDENCE_ACCEPT}
                    onChange={(e) => handleFileChange(e.target.files?.[0] ?? null)}
                  />
                </label>
              </p>
              {fileError && (
                <p role="alert" className="alert alert-error">
                  {fileError}
                </p>
              )}
              {submitError && (
                <p role="alert" className="alert alert-error">
                  {submitError}
                </p>
              )}
              <button
                type="submit"
                className="btn-primary"
                disabled={
                  submitting ||
                  (!note.trim() && !file) ||
                  (usage !== null &&
                    limits !== null &&
                    usage.items >= limits.maxItems)
                }
                aria-busy={submitting}
              >
                {submitting ? "Submitting…" : "Submit evidence"}
              </button>
            </form>
          ) : (
            <p className="muted" role="status">
              Evidence is locked: the dispute is {status.toLowerCase().replace(/_/g, " ")}.
            </p>
          )}
        </>
      )}
    </section>
  );
}

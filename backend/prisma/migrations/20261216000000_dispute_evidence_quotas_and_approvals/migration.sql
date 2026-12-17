-- Issue #517: cursor-stable evidence pagination index and content checksum.
ALTER TABLE "DisputeEvidence" ADD COLUMN "checksum" TEXT;
DROP INDEX IF EXISTS "DisputeEvidence_disputeId_createdAt_idx";
CREATE INDEX "DisputeEvidence_disputeId_createdAt_id_idx"
  ON "DisputeEvidence"("disputeId", "createdAt", "id");

-- Issue #519: persisted arbitrator approvals keyed by (dispute, panel version, arbitrator).
-- Unified with the approval-progress columns from #501/#563.
CREATE TABLE "DisputeApproval" (
  "id" TEXT NOT NULL,
  "disputeId" TEXT NOT NULL,
  "eventId" TEXT,
  "arbitrator" TEXT NOT NULL,
  "panelVersion" INTEGER NOT NULL DEFAULT 0,
  "clientShare" DECIMAL(36,18) NOT NULL DEFAULT 0,
  "freelancerShare" DECIMAL(36,18) NOT NULL DEFAULT 0,
  "ledger" BIGINT,
  "txHash" TEXT,
  "approvedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DisputeApproval_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DisputeApproval_eventId_key" ON "DisputeApproval"("eventId");
CREATE INDEX "DisputeApproval_disputeId_idx" ON "DisputeApproval"("disputeId");
CREATE UNIQUE INDEX "DisputeApproval_disputeId_panelVersion_arbitrator_key"
  ON "DisputeApproval"("disputeId", "panelVersion", "arbitrator");

ALTER TABLE "DisputeApproval"
  ADD CONSTRAINT "DisputeApproval_disputeId_fkey"
  FOREIGN KEY ("disputeId") REFERENCES "Dispute"("id") ON DELETE CASCADE ON UPDATE CASCADE;

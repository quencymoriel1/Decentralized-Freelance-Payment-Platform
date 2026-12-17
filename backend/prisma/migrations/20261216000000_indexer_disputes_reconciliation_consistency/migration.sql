-- AlterTable
ALTER TABLE "Milestone" ADD COLUMN     "preResolutionReleasedAmount" DECIMAL(36,18),
ADD COLUMN     "releaseEventIds" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "Dispute" ADD COLUMN     "approvalCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "approvalThreshold" INTEGER,
ADD COLUMN     "approvedBy" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "clientShareBaseUnits" BIGINT,
ADD COLUMN     "freelancerShareBaseUnits" BIGINT,
ADD COLUMN     "lastApprovalEventId" TEXT,
ADD COLUMN     "lastApprovalLedger" INTEGER,
ADD COLUMN     "lastApprovalTxHash" TEXT,
ADD COLUMN     "panelVersion" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "priorReleasedBaseUnits" BIGINT,
ADD COLUMN     "resolutionEventId" TEXT,
ADD COLUMN     "resolutionLedger" INTEGER,
ADD COLUMN     "resolutionNotified" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "resolutionTxHash" TEXT,
ADD COLUMN     "underReviewAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "IndexerCursor" ADD COLUMN     "failedEventId" TEXT,
ADD COLUMN     "failedLedger" INTEGER,
ADD COLUMN     "lastError" TEXT,
ADD COLUMN     "lastSafeLedger" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "IndexerDeadLetter" ADD COLUMN     "claimedAt" TIMESTAMP(3),
ADD COLUMN     "claimedBy" TEXT;

-- AlterTable
ALTER TABLE "Notification" ADD COLUMN     "dedupeKey" TEXT;

-- CreateTable
CREATE TABLE "MilestoneRelease" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "milestoneId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "amountBaseUnits" BIGINT NOT NULL,
    "ledger" INTEGER,
    "txHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MilestoneRelease_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IndexerProcessedEvent" (
    "id" TEXT NOT NULL,
    "ledger" INTEGER NOT NULL,
    "eventName" TEXT,
    "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ownerId" TEXT,

    CONSTRAINT "IndexerProcessedEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IndexerLease" (
    "id" TEXT NOT NULL,
    "network" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "acquiredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "heartbeatAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IndexerLease_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DisputeConfigState" (
    "id" TEXT NOT NULL DEFAULT 'main',
    "threshold" INTEGER,
    "panelSize" INTEGER,
    "panelVersion" INTEGER NOT NULL DEFAULT 0,
    "arbitrators" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "lastEventLedger" INTEGER,
    "lastEventId" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DisputeConfigState_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractConfigEvent" (
    "id" TEXT NOT NULL,
    "eventName" TEXT NOT NULL,
    "contractId" TEXT,
    "ledger" INTEGER NOT NULL,
    "txHash" TEXT,
    "payload" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContractConfigEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReconciliationRun" (
    "id" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'RUNNING',
    "trigger" TEXT NOT NULL DEFAULT 'scheduled',
    "checkedJobs" INTEGER NOT NULL DEFAULT 0,
    "mismatchCount" INTEGER NOT NULL DEFAULT 0,
    "repairedCount" INTEGER NOT NULL DEFAULT 0,
    "failedCount" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "summary" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReconciliationRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReconciliationAudit" (
    "id" TEXT NOT NULL,
    "runId" TEXT,
    "jobId" TEXT,
    "escrowId" BIGINT,
    "disputeId" TEXT,
    "entity" TEXT NOT NULL,
    "field" TEXT NOT NULL,
    "localValue" TEXT,
    "chainValue" TEXT,
    "repaired" BOOLEAN NOT NULL DEFAULT false,
    "sourceLedger" INTEGER,
    "sourceTxHash" TEXT,
    "sourceEventId" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReconciliationAudit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MilestoneRelease_eventId_key" ON "MilestoneRelease"("eventId");

-- CreateIndex
CREATE INDEX "MilestoneRelease_milestoneId_createdAt_idx" ON "MilestoneRelease"("milestoneId", "createdAt");

-- CreateIndex
CREATE INDEX "IndexerProcessedEvent_ledger_idx" ON "IndexerProcessedEvent"("ledger");

-- CreateIndex
CREATE INDEX "IndexerLease_expiresAt_idx" ON "IndexerLease"("expiresAt");

-- CreateIndex
CREATE INDEX "ContractConfigEvent_eventName_ledger_idx" ON "ContractConfigEvent"("eventName", "ledger");

-- CreateIndex
CREATE INDEX "ReconciliationRun_startedAt_idx" ON "ReconciliationRun"("startedAt");

-- CreateIndex
CREATE INDEX "ReconciliationAudit_jobId_idx" ON "ReconciliationAudit"("jobId");

-- CreateIndex
CREATE INDEX "ReconciliationAudit_runId_idx" ON "ReconciliationAudit"("runId");

-- CreateIndex
CREATE INDEX "ReconciliationAudit_escrowId_idx" ON "ReconciliationAudit"("escrowId");

-- CreateIndex
CREATE UNIQUE INDEX "Notification_dedupeKey_key" ON "Notification"("dedupeKey");

-- AddForeignKey
ALTER TABLE "MilestoneRelease" ADD CONSTRAINT "MilestoneRelease_milestoneId_fkey" FOREIGN KEY ("milestoneId") REFERENCES "Milestone"("id") ON DELETE CASCADE ON UPDATE CASCADE;


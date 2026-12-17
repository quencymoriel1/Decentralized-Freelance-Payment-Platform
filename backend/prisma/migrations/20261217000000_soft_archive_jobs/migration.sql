-- Soft archival (issue #553): keep jobs and ratings intact, hide archived jobs
-- from active listings, and restore by clearing this column.
ALTER TABLE "Job" ADD COLUMN "archivedAt" TIMESTAMP(3);

CREATE INDEX "Job_archivedAt_idx" ON "Job"("archivedAt");

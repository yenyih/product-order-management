ALTER TABLE "RefundLine"
  ADD COLUMN "terminationDueAt" TIMESTAMPTZ(3),
  ADD COLUMN "terminationError" TEXT,
  ADD CONSTRAINT "RefundLine_terminationResult_check" CHECK ("terminationResult" IN
    ('DONE', 'NOT_SUPPORTED', 'NOT_ALLOWED', 'NOT_USED', 'MISMATCH', 'FAILED'));

-- What the sweep brings back.
CREATE INDEX "RefundLine_refundId_termination_due_idx" ON "RefundLine" ("refundId")
  WHERE "terminationDueAt" IS NOT NULL;

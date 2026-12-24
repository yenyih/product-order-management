ALTER TABLE "Refund"
  ADD COLUMN "reportedAt" TIMESTAMPTZ(3),
  ADD COLUMN "rejectionReason" TEXT,
  ADD COLUMN "buyerRefundedAt" TIMESTAMPTZ(3),
  ADD COLUMN "buyerRefundedById" UUID,
  ADD COLUMN "paymentReference" TEXT,
  ADD CONSTRAINT "Refund_buyerRefundedById_fkey" FOREIGN KEY ("buyerRefundedById")
    REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  -- Each channel recognises its refunds by its own kind of key.
  ADD CONSTRAINT "Refund_key_check" CHECK (
    CASE channel WHEN 'WEBSITE' THEN "externalRefundId" ELSE "requestKey" END IS NULL),
  ADD CONSTRAINT "Refund_buyerRefundedAt_check"
    CHECK ((status IN ('BUYER_REFUNDED', 'CLOSED')) = ("buyerRefundedAt" IS NOT NULL)),
  ADD CONSTRAINT "Refund_payment_check" CHECK (
    ("paymentReference" IS NULL) = ("buyerRefundedById" IS NULL)
    AND ("paymentReference" IS NULL OR "buyerRefundedAt" IS NOT NULL)
    AND length("paymentReference") BETWEEN 1 AND 100);

ALTER TABLE "RefundLine"
  ADD COLUMN "heldUnitIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  ADD COLUMN "appliedAt" TIMESTAMPTZ(3),
  ADD COLUMN "usageCheckedAt" TIMESTAMPTZ(3),
  ADD COLUMN "usageDueAt" TIMESTAMPTZ(3),
  ADD COLUMN "profileState" TEXT,
  ADD COLUMN "usedMb" TEXT,
  ADD COLUMN "totalMb" TEXT,
  -- A line that took its effect is about a unit, and stays.
  ADD CONSTRAINT "RefundLine_applied_check"
    CHECK ("appliedAt" IS NULL OR (active AND "unitId" IS NOT NULL)),
  -- No provider credit for a refund that was rejected or withdrawn.
  ADD CONSTRAINT "RefundLine_recorded_active_check"
    CHECK ("creditStatus" <> 'RECORDED' OR active);

ALTER TABLE "EsimPurchase"
  ADD COLUMN "providerCreditUsd" DECIMAL(12,2),
  ADD COLUMN "creditRecordedById" UUID,
  ADD CONSTRAINT "EsimPurchase_creditRecordedById_fkey" FOREIGN KEY ("creditRecordedById")
    REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "EsimPurchase_providerCreditUsd_check"
    CHECK ("providerCreditUsd" BETWEEN 0 AND "costUsd"),
  ADD CONSTRAINT "EsimPurchase_creditRecordedById_check"
    CHECK (("providerCreditUsd" IS NULL) = ("creditRecordedById" IS NULL));

-- The refund list, and the part of it that still needs someone.
CREATE INDEX "Refund_requestedAt_id_idx" ON "Refund" ("requestedAt", "id");
CREATE INDEX "Refund_requestedAt_id_open_idx" ON "Refund" ("requestedAt", "id")
  WHERE "status" IN ('REQUESTED', 'APPROVED', 'BUYER_REFUNDED');
-- What the sweep brings back.
CREATE INDEX "RefundLine_refundId_usage_due_idx" ON "RefundLine" ("refundId")
  WHERE "usageDueAt" IS NOT NULL;

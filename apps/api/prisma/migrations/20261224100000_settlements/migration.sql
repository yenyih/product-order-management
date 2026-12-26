CREATE TABLE "OrderSettlement" (
  "id" UUID NOT NULL DEFAULT uuid_v7(),
  "orderId" UUID NOT NULL,
  "isFinal" BOOLEAN NOT NULL DEFAULT false,
  "readAt" TIMESTAMPTZ(3),
  "nextReadAt" TIMESTAMPTZ(3),
  "failedReads" INTEGER NOT NULL DEFAULT 0,
  "failingSince" TIMESTAMPTZ(3),
  "refundedAt" TIMESTAMPTZ(3),
  "isStale" BOOLEAN NOT NULL DEFAULT false,
  "beforeRefundMyr" DECIMAL(12,2),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "OrderSettlement_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "OrderSettlement_orderId_fkey" FOREIGN KEY ("orderId")
    REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "OrderSettlement_failedReads_check"
    CHECK ("failedReads" >= 0 AND ("failedReads" = 0) = ("failingSince" IS NULL)),
  CONSTRAINT "OrderSettlement_isFinal_check" CHECK (NOT "isFinal" OR "readAt" IS NOT NULL),
  CONSTRAINT "OrderSettlement_isStale_check" CHECK (NOT "isStale" OR "refundedAt" IS NOT NULL)
);
CREATE UNIQUE INDEX "OrderSettlement_orderId_key" ON "OrderSettlement"("orderId");
-- For the sweep: only what is still to be read.
CREATE INDEX "OrderSettlement_nextReadAt_due_idx" ON "OrderSettlement" ("nextReadAt")
  WHERE "nextReadAt" IS NOT NULL;

ALTER TABLE "OrderItemFinance"
  ADD COLUMN "feePct" DECIMAL(12,6),
  ADD COLUMN "settlementReadAt" TIMESTAMPTZ(3),
  ADD COLUMN "openReasons" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD CONSTRAINT "OrderItemFinance_feePct_check" CHECK ("feePct" >= 0);

-- Orders that were paid before this. The sweep finds those of the marketplaces, and calculates
-- their profit too. The website's have no settlement.
INSERT INTO "OrderSettlement" ("orderId", "nextReadAt")
SELECT id, now() FROM "Order" WHERE channel <> 'WEBSITE' AND "paidAt" IS NOT NULL;
INSERT INTO "OutboxEvent" (type, "entityId")
SELECT 'finance.stale', id FROM "Order" WHERE channel = 'WEBSITE' AND "paidAt" IS NOT NULL;

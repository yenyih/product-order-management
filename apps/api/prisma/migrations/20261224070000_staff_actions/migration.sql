ALTER TABLE "Order" ADD COLUMN "correctedEmail" TEXT;

ALTER TABLE "EsimPurchase" ADD COLUMN "failureDisprovedAt" TIMESTAMPTZ(3);

CREATE TABLE "AttentionFact" (
  "id" UUID NOT NULL DEFAULT uuid_v7(),
  "orderId" UUID NOT NULL,
  "code" TEXT NOT NULL,
  "facts" TEXT NOT NULL,
  "acknowledgedById" UUID,
  "acknowledgedAt" TIMESTAMPTZ(3),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AttentionFact_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AttentionFact_orderId_fkey" FOREIGN KEY ("orderId")
    REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "AttentionFact_acknowledgedById_fkey" FOREIGN KEY ("acknowledgedById")
    REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "AttentionFact_acknowledged_check"
    CHECK (("acknowledgedById" IS NULL) = ("acknowledgedAt" IS NULL))
);
CREATE UNIQUE INDEX "AttentionFact_orderId_code_facts_key"
  ON "AttentionFact"("orderId", "code", "facts");

-- Finds an order by its buyer's address, in any letter case. The address in use is the one that
-- staff gave, if they did.
CREATE INDEX "Order_email_orderedAt_id_idx"
  ON "Order" (lower(COALESCE("correctedEmail", "buyerEmail")), "orderedAt", "id");

-- The order list with a status that few orders have. Most are DELIVERED, and those are found soon
-- enough by date.
CREATE INDEX "Order_status_orderedAt_id_idx" ON "Order" ("status", "orderedAt", "id")
  WHERE "status" <> 'DELIVERED';
-- Fetches that staff have to look at, among all that worked.
CREATE INDEX "MarketplaceFetch_id_failed_idx" ON "MarketplaceFetch" ("id") WHERE "status" = 'FAILED';

ALTER TABLE "OrderSettlement"
  ADD COLUMN "isTriedDaily" BOOLEAN NOT NULL DEFAULT false,
  ADD CONSTRAINT "OrderSettlement_isTriedDaily_check"
    CHECK (NOT "isTriedDaily" OR "failingSince" IS NOT NULL);

-- An open conflict about a refund now keeps an order from being final, and an order from before
-- go-live, which was never read, gets a reason of its own.
INSERT INTO "OutboxEvent" (type, "entityId")
SELECT 'finance.stale', o.id FROM "Order" o LEFT JOIN "OrderSettlement" s ON s."orderId" = o.id
WHERE o."paidAt" IS NOT NULL AND ('REFUND_CONFLICT' = ANY(string_to_array(o."attentionReason", ','))
  OR (s."readAt" IS NULL AND s."nextReadAt" IS NULL AND s.id IS NOT NULL));

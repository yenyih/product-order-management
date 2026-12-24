ALTER TABLE "OrderSettlement"
  ADD COLUMN "sameTotalSince" TIMESTAMPTZ(3),
  ADD CONSTRAINT "OrderSettlement_sameTotalSince_check" CHECK ("sameTotalSince" <= "readAt");

-- The times and limits here are those of settlement-rules.ts. What the settlement noted about
-- refunds itself is exact. For older ones, the last report of the marketplace is the latest that
-- the amount can have changed.
CREATE TEMPORARY TABLE settlement_change AS
WITH refund AS (
  SELECT r."orderId", max(GREATEST(r."buyerRefundedAt", r."reportedAt")) AS at FROM "Refund" r
  WHERE r.status IN ('BUYER_REFUNDED', 'CLOSED') AND EXISTS (
    SELECT 1 FROM "RefundLine" l
    WHERE l."refundId" = r.id AND l.active AND l."buyerRefundMyr" > 0)
  GROUP BY r."orderId"
), item AS (
  SELECT "orderId", max("cancelledAt") AS at, bool_and("cancelledAt" IS NOT NULL) AS "isAll"
  FROM "OrderItem" GROUP BY "orderId"
), state AS (
  SELECT s.id, s."orderId", o.channel, o."orderedAt", s."readAt", s."nextReadAt",
    s."isFinal" AND NOT s."isStale" AS "wasFinal",
    COALESCE(s."refundedAt", refund.at) AS "refundedAt",
    GREATEST(o."cancelledAt", item.at) AS "cancelledAt",
    o."cancelledAt" IS NOT NULL OR COALESCE(item."isAll", false) AS "isAllCancelled"
  FROM "OrderSettlement" s JOIN "Order" o ON o.id = s."orderId"
  LEFT JOIN refund ON refund."orderId" = o.id LEFT JOIN item ON item."orderId" = o.id
), due AS (
  SELECT *, GREATEST("refundedAt", CASE WHEN "isAllCancelled" THEN "cancelledAt" END)
    + interval '14 days' AS "postedBy"
  FROM state
)
SELECT id, "orderId", "refundedAt", "readAt", "nextReadAt", "postedBy", "wasFinal",
  -- Lazada's figure has to be read a second time.
  "wasFinal" AND channel = 'SHOPEE' AND COALESCE("readAt" >= "postedBy", true)
    AND COALESCE("readAt" > "cancelledAt", true) AS "isFinal",
  now() >= GREATEST("orderedAt" + interval '120 days',
    GREATEST("refundedAt", "cancelledAt") + interval '30 days') AS "isOver"
FROM due;

UPDATE "OrderSettlement" s SET "isFinal" = new."isFinal", "refundedAt" = new."refundedAt",
  "sameTotalSince" = new."readAt", "updatedAt" = now(),
  "nextReadAt" = CASE
    WHEN new."isFinal" THEN NULL
    -- We had given up on it, or it is from before go-live.
    WHEN new."nextReadAt" IS NULL AND NOT new."wasFinal" AND new."isOver" THEN NULL
    ELSE GREATEST(COALESCE(new."nextReadAt", new."readAt" + interval '24 hours', now()),
      new."postedBy") END
FROM settlement_change new WHERE new.id = s.id;

-- Their profit is saved as final.
INSERT INTO "OutboxEvent" (type, "entityId")
SELECT 'finance.stale', "orderId" FROM settlement_change WHERE "wasFinal" AND NOT "isFinal";
DROP TABLE settlement_change;

ALTER TABLE "OrderSettlement" DROP COLUMN "isStale", DROP COLUMN "beforeRefundMyr";

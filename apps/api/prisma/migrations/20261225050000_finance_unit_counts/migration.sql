-- The reports count units, which OrderItemFinance didn't say. recompute saves both from now on.
ALTER TABLE "OrderItemFinance"
  ADD COLUMN "unitsSold" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "unitsRefunded" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "OrderItemFinance"
  ADD CONSTRAINT "OrderItemFinance_units_check" CHECK ("unitsSold" >= 0 AND "unitsRefunded" >= 0);

-- The rows that are there, counted as unitCountsOf in finance-rules.ts does.
WITH lines AS (
  SELECT l."orderItemId", count(*) AS active,
    count(*) FILTER (WHERE r.status IN ('APPROVED', 'BUYER_REFUNDED', 'CLOSED')) AS standing
  FROM "RefundLine" l JOIN "Refund" r ON r.id = l."refundId"
  WHERE l.active GROUP BY l."orderItemId"
), counts AS (
  SELECT i.id,
    CASE WHEN o."cancelledAt" IS NULL AND i."cancelledAt" IS NULL THEN i.quantity
      ELSE LEAST(COALESCE(lines.active, 0), i.quantity) END AS sold,
    LEAST(COALESCE(lines.standing, 0), i.quantity) AS refunded
  FROM "OrderItem" i JOIN "Order" o ON o.id = i."orderId"
  LEFT JOIN lines ON lines."orderItemId" = i.id
)
UPDATE "OrderItemFinance" f SET "unitsSold" = counts.sold, "unitsRefunded" = counts.refunded
FROM counts WHERE counts.id = f."orderItemId";

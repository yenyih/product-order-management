-- Orders with everything cancelled can be final now, so those that we had given up are read once
-- more. One from before go-live was never asked about: it has neither a read nor a failure.
UPDATE "OrderSettlement" s SET "nextReadAt" = now(), "updatedAt" = now()
FROM "Order" o
WHERE o.id = s."orderId" AND s."nextReadAt" IS NULL AND NOT s."isFinal"
  AND (s."readAt" IS NOT NULL OR s."failedReads" > 0)
  AND (o."cancelledAt" IS NOT NULL OR (
    EXISTS (SELECT 1 FROM "OrderItem" i WHERE i."orderId" = o.id)
    AND NOT EXISTS (SELECT 1 FROM "OrderItem" i WHERE i."orderId" = o.id AND i."cancelledAt" IS NULL)));

-- The 14 days of settlement-rules.ts now count for the cancellation of a single item too.
WITH cancelled AS (
  SELECT i."orderId", max(i."cancelledAt") + interval '14 days' AS "postedBy"
  FROM "OrderItem" i WHERE i."cancelledAt" IS NOT NULL GROUP BY i."orderId"
), reopened AS (
  UPDATE "OrderSettlement" s SET "isFinal" = false,
    "nextReadAt" = GREATEST(now(), cancelled."postedBy"), "updatedAt" = now()
  FROM cancelled
  WHERE cancelled."orderId" = s."orderId" AND s."isFinal" AND s."readAt" < cancelled."postedBy"
  RETURNING s."orderId"
)
INSERT INTO "OutboxEvent" (type, "entityId") SELECT 'finance.stale', "orderId" FROM reopened;

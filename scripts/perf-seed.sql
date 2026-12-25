-- The data of `pnpm perf:check`: 400,000 orders of 400 days with 500,000 items, on top of the
-- catalogue, listings and users of the normal seed. Only for the database `perf`, which the check
-- makes and drops itself.
--
-- Most orders are old, delivered and settled. A few percent are open, about 1% need attention, 5% are
-- of one day. Events are kept for 90 days, as Cleanup does. Rows go in by age, as they would have.

DO $$ BEGIN
  IF current_database() <> 'perf' THEN RAISE EXCEPTION 'Only for the database "perf"'; END IF;
END $$;
SET statement_timeout = 0;
SET work_mem = '64MB';
SET synchronous_commit = off;
SELECT setseed(0.22);

-- ---------------------------------------------------------------- What each order is like

CREATE TEMP TABLE product AS
SELECT row_number() OVER (ORDER BY p."productCode") AS k, p.id, p."netPriceUsd" AS cost,
  p."destinationId", COALESCE(p.raw->>'productName', p."productCode") AS name
FROM "ProviderProduct" p WHERE p."onSale";

CREATE TEMP TABLE o AS
WITH placed AS (
  SELECT g AS n, now() - interval '400 days' * (1 - g / 380000.0) AS at
  FROM generate_series(1, 380000) g
  UNION ALL
  SELECT 380000 + g, date_trunc('day', now()) - interval '45 days' + interval '1 day' * (g / 20001.0)
  FROM generate_series(1, 20000) g
), drawn AS MATERIALIZED (
  SELECT *, now() - at < interval '10 days' AS "isNew", random() AS a, random() AS b, random() AS c,
    random() AS d
  FROM placed ORDER BY at, n
)
SELECT uuid_v7() AS id, n, at, c, "isNew", now() - at AS age,
  (CASE WHEN a < 0.30 THEN 'WEBSITE' WHEN a < 0.75 THEN 'SHOPEE' ELSE 'LAZADA' END)::"Channel" AS channel,
  CASE
    WHEN "isNew" THEN CASE
      WHEN b < 0.12 THEN 'unpaid' WHEN b < 0.16 THEN 'cancelled' WHEN b < 0.22 THEN 'attention'
      WHEN b < 0.70 THEN 'processing' WHEN b < 0.78 THEN 'partial' ELSE 'delivered' END
    WHEN b < 0.030 THEN 'cancelled' WHEN b < 0.050 THEN 'refunded' WHEN b < 0.0525 THEN 'refunding'
    WHEN b < 0.0575 THEN 'refused' WHEN b < 0.0675 THEN 'attention' ELSE 'delivered'
  END AS kind,
  CASE WHEN d < 0.60 THEN 'PURCHASE_FAILED' WHEN d < 0.75 THEN 'NO_BUYER_EMAIL'
    WHEN d < 0.85 THEN 'PURCHASE_DELAYED' WHEN d < 0.95 THEN 'REFUND_CONFLICT' ELSE 'UNKNOWN_SKU'
  END AS code
FROM drawn ORDER BY at, n;
ALTER TABLE o ADD PRIMARY KEY (id);

CREATE TEMP TABLE i AS
WITH drawn AS MATERIALIZED (
  SELECT o.*, line, random() AS q,
    -- Some products sell far better than others.
    1 + floor(power(random(), 2) * (SELECT count(*) FROM product))::int AS k
  FROM o CROSS JOIN LATERAL generate_series(1,
    CASE WHEN n % 20 = 0 THEN 3 WHEN n % 20 <= 3 THEN 2 ELSE 1 END) line
  ORDER BY at, n, line
)
SELECT uuid_v7() AS "itemId", drawn.*, p.id AS "productId", p.cost, p."destinationId", p.name,
  round(p.cost * 6, 2) AS price,
  CASE WHEN q < 0.85 THEN 1 WHEN q < 0.95 THEN 2 ELSE 5 END AS quantity,
  kind = 'attention' AND code = 'UNKNOWN_SKU' AS "isUnknown"
FROM drawn JOIN product p USING (k) ORDER BY at, n, line;
ANALYZE i;

CREATE TEMP TABLE u AS
WITH drawn AS MATERIALIZED (
  SELECT i.*, unit, random() AS r, random() AS s, random() AS t
  FROM i CROSS JOIN LATERAL generate_series(1, quantity) unit WHERE NOT "isUnknown"
)
SELECT uuid_v7() AS "unitId", uuid_v7() AS "purchaseId", drawn.*,
  row_number() OVER (ORDER BY at, n, line, unit) AS k2,
  (CASE
    WHEN kind = 'cancelled' THEN 'CANCELLED' WHEN kind = 'refunded' THEN 'REFUNDED'
    WHEN kind = 'unpaid' THEN 'PENDING'
    WHEN kind = 'processing' THEN
      CASE WHEN r < 0.2 THEN 'PENDING' WHEN r < 0.8 THEN 'PURCHASING' ELSE 'ISSUED' END
    WHEN kind = 'partial' AND (line > 1 OR unit > 1) THEN 'PURCHASING'
    WHEN kind = 'attention' AND code = 'PURCHASE_FAILED' THEN 'FAILED'
    WHEN kind = 'attention' AND code = 'PURCHASE_DELAYED' THEN 'PURCHASING'
    WHEN kind = 'attention' AND code = 'NO_BUYER_EMAIL' THEN 'ISSUED'
    ELSE 'DELIVERED' END)::"UnitStatus" AS status,
  -- What is being bought was sent in the last minutes, except for a few that are late.
  CASE
    WHEN kind = 'attention' AND code = 'PURCHASE_DELAYED' THEN at + interval '5 seconds'
    WHEN kind IN ('processing', 'partial') AND s < 0.95 THEN GREATEST(at, now() - interval '27 minutes' * t)
    ELSE at + interval '5 seconds' END AS "sentAt"
FROM drawn ORDER BY at, n, line, unit;
ANALYZE u;

-- ---------------------------------------------------------------- Orders

INSERT INTO "Order" (id, channel, "externalOrderId", status, "buyerName", "buyerEmail", "buyerExternalId",
  "grossMyr", "usdMyrRate", "orderedAt", "paidAt", "cancelledAt", "channelConfirmedAt",
  "accessTokenHash", "attentionReason", "createdAt", "updatedAt")
SELECT o.id, o.channel, 'P' || lpad(o.n::text, 9, '0'),
  (CASE kind WHEN 'unpaid' THEN 'PENDING_PAYMENT' WHEN 'cancelled' THEN 'CANCELLED'
    WHEN 'refunded' THEN 'REFUNDED' WHEN 'processing' THEN 'PROCESSING'
    WHEN 'partial' THEN 'PARTIALLY_DELIVERED' WHEN 'attention' THEN 'NEEDS_ATTENTION'
    ELSE 'DELIVERED' END)::"OrderStatus",
  'Buyer ' || o.n,
  -- A third of the buyers come back. Shopee hides most addresses.
  CASE WHEN kind = 'attention' AND code = 'NO_BUYER_EMAIL' THEN NULL
    WHEN channel = 'SHOPEE' AND c < 0.6 THEN NULL
    ELSE 'buyer' || (o.n % 270000) || '@example.test' END,
  CASE WHEN channel <> 'WEBSITE' THEN 'b' || (o.n % 270000) END,
  g.gross, 4, at,
  CASE WHEN kind = 'unpaid' OR (kind = 'cancelled' AND c < 0.8) THEN NULL ELSE at + interval '1 minute' END,
  CASE WHEN kind = 'cancelled' THEN at + interval '1 hour' END,
  CASE WHEN channel <> 'WEBSITE' AND c < 0.999
      AND (kind IN ('delivered', 'refunded', 'refunding', 'refused') OR (kind = 'attention' AND code = 'REFUND_CONFLICT'))
    THEN at + interval '3 minutes' END,
  CASE WHEN kind IN ('delivered', 'refunded', 'refunding', 'refused', 'partial')
    THEN encode(sha256(('perf-' || o.n)::bytea), 'hex') END,
  CASE WHEN kind = 'attention' THEN code END, at, at + interval '5 minutes'
FROM o JOIN (SELECT id, sum(price * quantity) AS gross FROM i GROUP BY id) g USING (id)
ORDER BY at, o.n;

INSERT INTO "OrderItem" (id, "orderId", "externalLineId", sku, "variationId", "productId",
  "titleSnapshot", "unitPriceMyr", quantity, "cancelledAt", "createdAt", "updatedAt")
SELECT "itemId", i.id, line::text, COALESCE(v.sku, 'UNKNOWN-' || k),
  CASE WHEN NOT "isUnknown" THEN v.id END, CASE WHEN NOT "isUnknown" THEN i."productId" END,
  name, price, quantity, NULL, at, at
FROM i LEFT JOIN "ListingVariation" v
  ON v.channel = i.channel AND v."productId" = i."productId" AND v.active
ORDER BY at, n, line;

INSERT INTO "EsimUnit" (id, "orderItemId", "unitIndex", status, "deliveredAt", "deliveryHold",
  "createdAt", "updatedAt")
SELECT "unitId", "itemId", unit, status,
  CASE WHEN status IN ('DELIVERED', 'REFUNDED') THEN "sentAt" + interval '1 minute' END,
  kind IN ('refunded', 'refunding'), at,
  CASE WHEN status IN ('PENDING', 'PURCHASING') THEN "sentAt" ELSE "sentAt" + interval '1 minute' END
FROM u ORDER BY k2;

-- 3 in 100 needed a second attempt.
INSERT INTO "EsimPurchase" ("unitId", "attemptNo", "idempotencyKey", "channelOrderNo", status, "costUsd",
  "failureCode", "sendCount", "submittedAt", "lastSentAt", "failureReportedAt", "resolvedAt",
  "createdAt", "updatedAt")
SELECT "unitId", 1, 'perf-a-' || k2, 'PA' || k2, 'FAILED', cost, '5044', 1, at + interval '2 seconds',
  at + interval '2 seconds', at + interval '3 seconds', at + interval '3 seconds', at, at
FROM u WHERE status IN ('DELIVERED', 'REFUNDED', 'ISSUED') AND r < 0.03 ORDER BY k2;

INSERT INTO "EsimPurchase" (id, "unitId", "attemptNo", "idempotencyKey", "channelOrderNo", status,
  "costUsd", "providerOrderNo", iccid, "qrCode", "orderStatus", "orderStatusAt", "profileState",
  "profileStateAt", "failureCode", "sendCount", "submittedAt", "lastSentAt", "resolvedAt", "createdAt",
  "updatedAt")
SELECT "purchaseId", "unitId", CASE WHEN "isDone" AND r < 0.03 THEN 2 ELSE 1 END, 'perf-' || k2, 'PO' || k2,
  (CASE WHEN "isDone" THEN 'SUCCEEDED' WHEN status = 'PENDING' THEN 'CREATED'
    WHEN status = 'FAILED' THEN 'FAILED' ELSE 'SUBMITTED' END)::"PurchaseStatus",
  cost,
  CASE WHEN "isDone" OR (status = 'PURCHASING' AND t < 0.9) THEN 'PV' || k2 END,
  CASE WHEN "isDone" THEN '8985' || lpad(k2::text, 15, '0') END,
  CASE WHEN "isDone" THEN 'LPA:1$smdp.example.test$' || md5(k2::text) END,
  CASE WHEN "isDone" THEN CASE WHEN s < 0.8 THEN 'ACTIVATED' ELSE 'ISSUED' END END,
  CASE WHEN "isDone" THEN "sentAt" + interval '1 minute' END,
  CASE WHEN "isDone" THEN CASE WHEN s < 0.8 THEN 'Enabled' ELSE 'Released' END END,
  CASE WHEN "isDone" THEN "sentAt" + interval '1 minute' END,
  CASE WHEN status = 'FAILED' THEN '4010' END,
  CASE WHEN status = 'PENDING' THEN 0 ELSE 1 END,
  CASE WHEN status <> 'PENDING' THEN "sentAt" END, CASE WHEN status <> 'PENDING' THEN "sentAt" END,
  CASE WHEN "isDone" OR status = 'FAILED' THEN "sentAt" + interval '1 minute' END, "sentAt", "sentAt"
FROM (SELECT *, status IN ('DELIVERED', 'REFUNDED', 'ISSUED') AS "isDone" FROM u) u
WHERE status <> 'CANCELLED' AND kind <> 'unpaid' ORDER BY k2;

INSERT INTO "DeliveryAttempt" ("unitId", medium, status, "sentAt", error, "createdAt", "updatedAt")
SELECT "unitId", (CASE WHEN channel = 'SHOPEE' THEN 'CHAT' ELSE 'EMAIL' END)::"DeliveryMedium",
  (CASE WHEN try = 1 THEN 'SENT' ELSE 'FAILED' END)::"DeliveryStatus",
  CASE WHEN try = 1 THEN "sentAt" + interval '1 minute' END,
  CASE WHEN try = 0 THEN 'the mail server did not answer' END,
  "sentAt" + interval '30 seconds', "sentAt" + interval '1 minute'
FROM u CROSS JOIN LATERAL generate_series(CASE WHEN s < 0.03 THEN 0 ELSE 1 END, 1) try
WHERE status IN ('DELIVERED', 'REFUNDED') ORDER BY k2, try;

-- What is open, and what staff have settled.
INSERT INTO "AttentionFact" ("orderId", code, facts, "acknowledgedById", "acknowledgedAt", "createdAt", "updatedAt")
SELECT o.id, code, md5(o.n::text), NULL, NULL, at, at FROM o WHERE kind = 'attention'
UNION ALL
SELECT o.id, 'ORDER_CHANGED', md5(o.n::text), (SELECT id FROM "User" ORDER BY email LIMIT 1),
  at + interval '1 day', at, at
FROM o WHERE kind = 'delivered' AND n % 200 = 0 AND at < now() - interval '2 days';

-- ---------------------------------------------------------------- Refunds and money

CREATE TEMP TABLE r AS
SELECT uuid_v7() AS "refundId", o.*, "requestedAt",
  CASE kind WHEN 'refused' THEN 'REJECTED' WHEN 'refunded' THEN CASE WHEN c < 0.95 THEN 'CLOSED' ELSE 'BUYER_REFUNDED' END
    ELSE CASE WHEN c < 0.6 OR channel <> 'WEBSITE' THEN 'REQUESTED' ELSE 'APPROVED' END END AS "refundStatus"
FROM o CROSS JOIN LATERAL (SELECT LEAST(at + interval '5 days' * c, now()) AS "requestedAt") x
WHERE kind IN ('refunded', 'refunding', 'refused') ORDER BY "requestedAt";

INSERT INTO "Refund" (id, "orderId", channel, "externalRefundId", "requestKey", status, reason,
  "requestedAt", "decidedAt", "buyerRefundedAt", "createdAt", "updatedAt")
SELECT "refundId", id, channel, CASE WHEN channel <> 'WEBSITE' THEN 'R' || n END,
  CASE WHEN channel = 'WEBSITE' THEN 'perf-refund-' || n END, "refundStatus"::"RefundStatus",
  'The trip was cancelled', "requestedAt",
  CASE WHEN "refundStatus" <> 'REQUESTED' THEN "requestedAt" + interval '1 hour' END,
  CASE WHEN "refundStatus" IN ('CLOSED', 'BUYER_REFUNDED') THEN "requestedAt" + interval '1 day' END,
  "requestedAt", "requestedAt"
FROM r ORDER BY "requestedAt";

INSERT INTO "RefundLine" ("refundId", "orderId", "orderItemId", "unitId", active, "appliedAt",
  "usageAtRequest", "usageCheckedAt", "usageDueAt", "buyerRefundMyr", "providerCreditUsd", "creditStatus",
  "terminationResult", "terminationDueAt", "createdAt", "updatedAt")
SELECT "refundId", u.id, u."itemId", u."unitId", "refundStatus" <> 'REJECTED',
  CASE WHEN u.kind = 'refunded' THEN "requestedAt" + interval '1 day' END, 'NOT_ACTIVATED', "requestedAt",
  -- What the sweep brings back.
  CASE WHEN "refundStatus" = 'REQUESTED' AND u.s < 0.1 THEN "requestedAt" END,
  CASE WHEN "refundStatus" <> 'REJECTED' THEN u.price END,
  CASE WHEN "refundStatus" = 'CLOSED' THEN u.cost END,
  (CASE "refundStatus" WHEN 'CLOSED' THEN 'RECORDED' WHEN 'BUYER_REFUNDED' THEN 'PENDING'
    ELSE 'NOT_NEEDED' END)::"CreditStatus",
  CASE WHEN u.kind = 'refunded' AND u.s >= 0.01 THEN 'DONE' END,
  CASE WHEN u.kind = 'refunded' AND u.s < 0.01 THEN "requestedAt" END, "requestedAt", "requestedAt"
FROM r JOIN u ON u.id = r.id ORDER BY "requestedAt", u.k2;

-- After a month a settlement is final. Before that it is read again now and then.
INSERT INTO "OrderSettlement" ("orderId", "isFinal", "readAt", "sameTotalSince", "nextReadAt", "createdAt", "updatedAt")
SELECT id, age > interval '30 days', CASE WHEN age > interval '1 day' THEN now() - interval '1 day' * c END,
  CASE WHEN age > interval '1 day' THEN now() - interval '1 day' * c END,
  CASE WHEN age <= interval '30 days' THEN now() + interval '1 day' * (c - 0.01) END, at, at
FROM o WHERE channel <> 'WEBSITE' AND kind NOT IN ('unpaid', 'cancelled') ORDER BY at, n;

INSERT INTO "SettlementEntry" ("orderId", "orderItemId", source, "externalId", type, "amountMyr",
  "occurredAt", "fetchedAt", "createdAt", "updatedAt")
SELECT id, "itemId", channel::text::"IntegrationSource", 'S' || n || '-' || line || '-' || part,
  CASE part WHEN 1 THEN 'Item price' ELSE 'Commission' END,
  CASE part WHEN 1 THEN price * quantity ELSE -round(price * quantity * 0.1, 2) END, at + interval '7 days',
  at + interval '8 days', at + interval '8 days', at + interval '8 days'
FROM i CROSS JOIN generate_series(1, 2) part
WHERE channel <> 'WEBSITE' AND kind NOT IN ('unpaid', 'cancelled') AND age > interval '8 days'
ORDER BY at, n, line, part;

INSERT INTO "OrderItemFinance" ("orderItemId", "orderId", "orderDate", channel, "destinationId", "productId",
  "earnedMyr", "costMyr", "providerCreditMyr", "buyerRefundMyr", "profitMyr", state, "feePct",
  "openReasons", "unitsSold", "unitsRefunded", "computedAt", "createdAt", "updatedAt")
SELECT "itemId", id, (at AT TIME ZONE 'Asia/Kuala_Lumpur')::date, channel,
  CASE WHEN NOT "isUnknown" THEN "destinationId" END, CASE WHEN NOT "isUnknown" THEN "productId" END,
  earned, spent, credit, refund, earned - spent + credit,
  (CASE WHEN "isFinal" THEN 'FINAL' ELSE 'ESTIMATED' END)::"FinanceState",
  CASE WHEN channel = 'WEBSITE' OR NOT "isFinal" THEN 10 END,
  CASE WHEN "isFinal" THEN '{}' ELSE '{SETTLEMENT_NOT_FINAL}'::text[] END, quantity,
  CASE WHEN kind = 'refunded' THEN quantity ELSE 0 END, at + interval '10 days', at, at
FROM (
  SELECT i.*, age > interval '30 days' AND kind NOT IN ('attention', 'refunding') AS "isFinal",
    CASE WHEN kind = 'refunded' THEN 0 ELSE round(price * quantity * 0.9, 2) END AS earned,
    CASE WHEN "isUnknown" THEN 0 ELSE round(cost * 4 * quantity, 2) END AS spent,
    CASE WHEN kind = 'refunded' THEN round(cost * 4 * quantity, 2) ELSE 0 END AS credit,
    CASE WHEN kind = 'refunded' THEN price * quantity ELSE 0 END AS refund
  FROM i WHERE kind NOT IN ('unpaid', 'cancelled')) i
ORDER BY at, n, line;

-- ---------------------------------------------------------------- Events

-- All were sent, and those about profit were taken care of, except for a few that got lost.
INSERT INTO "OutboxEvent" (type, "entityId", "publishedAt", "handledAt", "createdAt", "updatedAt")
SELECT type, entity, made + interval '1 second',
  CASE WHEN type = 'finance.stale' AND e.lot >= 0.002 THEN made + interval '2 seconds' END, made, made
FROM (
  SELECT 'purchase.requested' AS type, "purchaseId"::text AS entity, "sentAt" AS made, random() AS lot
  FROM u WHERE age < interval '90 days' AND status <> 'CANCELLED' AND kind <> 'unpaid'
  UNION ALL
  SELECT 'esim.issued', "unitId"::text, "sentAt" + interval '20 seconds', random()
  FROM u WHERE age < interval '90 days' AND status IN ('DELIVERED', 'REFUNDED', 'ISSUED')
  UNION ALL
  SELECT 'order.fetch', channel || ':ORDER:P' || lpad(n::text, 9, '0'), at, random()
  FROM o WHERE age < interval '90 days' AND channel <> 'WEBSITE'
  UNION ALL
  SELECT 'order.fulfilled', id::text, at + interval '2 minutes', random()
  FROM o WHERE age < interval '90 days' AND kind = 'delivered'
  UNION ALL
  SELECT 'finance.stale', id::text, at + interval '9 days' * (part - 1), random()
  FROM o CROSS JOIN generate_series(1, 4) part
  WHERE age < interval '90 days' AND age > interval '9 days' * (part - 1) AND kind <> 'unpaid'
) e
ORDER BY made;
-- What the relay finds: a moment's work, a part of it claimed by another worker.
INSERT INTO "OutboxEvent" (type, "entityId", "claimedUntil")
SELECT 'finance.stale', id::text, CASE WHEN n % 4 = 0 THEN now() + interval '1 hour' END
FROM o WHERE age < interval '1 day' ORDER BY at DESC LIMIT 600;

INSERT INTO "InboundEvent" (source, "dedupeKey", payload, "processedAt", "createdAt", "updatedAt")
SELECT source::"IntegrationSource", key, payload, made + interval '1 second', made, made + interval '1 second'
FROM (
  SELECT 'PROVIDER' AS source, 'PV' || k2 || '-' || part AS key, "sentAt" + interval '20 seconds' AS made,
    jsonb_build_object('orderNo', 'PV' || k2, 'iccid', '8985' || lpad(k2::text, 15, '0'), 'state', part,
      'padding', repeat('x', 300)) AS payload
  FROM u CROSS JOIN generate_series(1, 2) part
  WHERE age < interval '90 days' AND status IN ('DELIVERED', 'REFUNDED', 'ISSUED')
  UNION ALL
  SELECT channel::text, 'P' || n || '-' || part, at + interval '1 hour' * (part - 1),
    jsonb_build_object('order', 'P' || lpad(n::text, 9, '0'), 'status', part, 'padding', repeat('x', 300))
  FROM o CROSS JOIN generate_series(1, 3) part
  WHERE age < interval '90 days' AND channel <> 'WEBSITE'
) e
ORDER BY made;
INSERT INTO "InboundEvent" (source, "dedupeKey", payload, "createdAt")
SELECT 'PROVIDER', 'open-' || g, '{}', now() - interval '1 second' * g FROM generate_series(1, 200) g;

INSERT INTO "MarketplaceFetch" (channel, kind, "externalId", status, "requestedAt", attempts, "lastError",
  "createdAt", "updatedAt")
SELECT channel, 'ORDER', 'P' || lpad(n::text, 9, '0'),
  (CASE WHEN c < 0.0003 THEN 'FAILED' WHEN "isNew" AND c < 0.02 THEN 'PENDING' ELSE 'DONE' END)::"FetchStatus",
  at, 1, CASE WHEN c < 0.0003 THEN 'order/detail: no answer' END, at, at
FROM o WHERE channel <> 'WEBSITE' ORDER BY at, n;

INSERT INTO "AuditLog" ("actorId", action, entity, "entityId", before, after, "createdAt")
SELECT CASE WHEN n % 40 <> 0 THEN staff.id END, 'order.acknowledge', 'Order', o.id::text, NULL,
  '{"codes": ["ORDER_CHANGED"]}', at + interval '1 hour'
FROM o JOIN (SELECT id, row_number() OVER (ORDER BY email) - 1 AS k, count(*) OVER () AS c FROM "User") staff
  ON staff.k = o.n % staff.c
WHERE n % 4 = 0 ORDER BY at, n;

-- On the website, as no limit of a listing is in the way there.
INSERT INTO "ChannelPrice" (channel, "productId", "overrideMyr", "setById")
SELECT 'WEBSITE', id, round(cost * 4 * 0.9, 2), (SELECT id FROM "User" ORDER BY email LIMIT 1)
FROM product WHERE k <= 100;

DROP TABLE product, o, i, u, r;

ALTER TABLE "OutboxEvent" ADD COLUMN "handledAt" TIMESTAMPTZ(3);

-- What was published before this counts as handled.
UPDATE "OutboxEvent" SET "handledAt" = "publishedAt", "updatedAt" = now()
WHERE type = 'finance.stale' AND "publishedAt" IS NOT NULL;

-- For calculations, which mark the events of their orders, and for the sweep after lost ones.
CREATE INDEX "OutboxEvent_entityId_publishedAt_unhandled_idx" ON "OutboxEvent" ("entityId", "publishedAt")
  WHERE type = 'finance.stale' AND "handledAt" IS NULL;

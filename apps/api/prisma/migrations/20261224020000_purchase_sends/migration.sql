ALTER TABLE "EsimPurchase" ADD COLUMN "sendCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "EsimPurchase" ADD COLUMN "lastSentAt" TIMESTAMPTZ(3);
ALTER TABLE "EsimPurchase" ADD COLUMN "boughtLateAt" TIMESTAMPTZ(3);

CREATE INDEX "OutboxEvent_entityId_type_createdAt_idx"
  ON "OutboxEvent"("entityId", "type", "createdAt");

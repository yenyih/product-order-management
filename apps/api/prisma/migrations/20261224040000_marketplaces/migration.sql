ALTER TABLE "IntegrationToken" ADD COLUMN "renewingUntil" TIMESTAMPTZ(3), ADD COLUMN "renewalError" TEXT;
ALTER TABLE "SyncCursor" ADD COLUMN "leasedUntil" TIMESTAMPTZ(3);

ALTER TABLE "Order" ADD COLUMN "channelConfirmedAt" TIMESTAMPTZ(3);
ALTER TABLE "OrderItem" ADD COLUMN "cancelledAt" TIMESTAMPTZ(3),
  ADD COLUMN "priceIsEstimate" BOOLEAN NOT NULL DEFAULT false;

CREATE TYPE "FetchKind" AS ENUM ('ORDER', 'REFUND');
CREATE TYPE "FetchStatus" AS ENUM ('PENDING', 'DONE', 'FAILED');
CREATE TABLE "MarketplaceFetch" (
  "id" UUID NOT NULL DEFAULT uuid_v7(),
  "channel" "Channel" NOT NULL,
  "kind" "FetchKind" NOT NULL,
  "externalId" TEXT NOT NULL,
  "status" "FetchStatus" NOT NULL DEFAULT 'PENDING',
  "requestedAt" TIMESTAMPTZ(3) NOT NULL,
  "firstTriedAt" TIMESTAMPTZ(3),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "lastError" TEXT,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MarketplaceFetch_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "MarketplaceFetch_channel_kind_externalId_key"
  ON "MarketplaceFetch"("channel", "kind", "externalId");

-- For the sweeps: only what is still open.
CREATE INDEX "MarketplaceFetch_requestedAt_pending_idx"
  ON "MarketplaceFetch" ("requestedAt") WHERE "status" = 'PENDING';
CREATE INDEX "Order_id_unconfirmed_idx" ON "Order" ("id")
  WHERE "status" = 'DELIVERED' AND "channel" <> 'WEBSITE' AND "channelConfirmedAt" IS NULL;

ALTER TABLE "Order" ADD COLUMN "buyerExternalId" TEXT;
ALTER TYPE "DeliveryMedium" ADD VALUE 'CHAT';

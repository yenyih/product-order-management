-- PostgreSQL 17 has no built-in uuidv7(); on 18, replace this with it.
-- A random UUID whose first 48 bits become the current time in milliseconds and whose version
-- changes from 4 (0100) to 7 (0111). clock_timestamp(), not now(), so ids made later in one
-- transaction still sort later.
CREATE FUNCTION uuid_v7() RETURNS uuid
LANGUAGE sql VOLATILE PARALLEL SAFE
AS $$
  SELECT encode(
    set_bit(
      set_bit(
        overlay(
          uuid_send(gen_random_uuid())
          PLACING substring(int8send(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
          FROM 1 FOR 6
        ),
        52, 1
      ),
      53, 1
    ),
    'hex'
  )::uuid
$$;

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "Channel" AS ENUM ('WEBSITE', 'SHOPEE', 'LAZADA');

-- CreateEnum
CREATE TYPE "IntegrationSource" AS ENUM ('PROVIDER', 'SHOPEE', 'LAZADA');

-- CreateEnum
CREATE TYPE "ProductType" AS ENUM ('DAILY_PACK', 'DATA_PACK');

-- CreateEnum
CREATE TYPE "ListingStatus" AS ENUM ('DRAFT', 'PUBLISHING', 'LIVE', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "PushStatus" AS ENUM ('PENDING', 'SYNCED', 'FAILED');

-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('PENDING_PAYMENT', 'PROCESSING', 'PARTIALLY_DELIVERED', 'DELIVERED', 'NEEDS_ATTENTION', 'CANCELLED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "UnitStatus" AS ENUM ('PENDING', 'PURCHASING', 'ISSUED', 'DELIVERED', 'FAILED', 'CANCELLED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "PurchaseStatus" AS ENUM ('CREATED', 'SUBMITTED', 'SUCCEEDED', 'FAILED', 'SURPLUS', 'CANCELLED');

-- CreateEnum
CREATE TYPE "DeliveryMedium" AS ENUM ('EMAIL', 'STAFF_LINK');

-- CreateEnum
CREATE TYPE "DeliveryStatus" AS ENUM ('PENDING', 'SENT', 'FAILED');

-- CreateEnum
CREATE TYPE "RefundStatus" AS ENUM ('REQUESTED', 'APPROVED', 'BUYER_REFUNDED', 'CLOSED', 'REJECTED', 'WITHDRAWN');

-- CreateEnum
CREATE TYPE "UsageAtRequest" AS ENUM ('NOT_ACTIVATED', 'USED', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "CreditStatus" AS ENUM ('NOT_NEEDED', 'PENDING', 'RECORDED');

-- CreateEnum
CREATE TYPE "FinanceState" AS ENUM ('ESTIMATED', 'FINAL');

-- CreateEnum
CREATE TYPE "Role" AS ENUM ('ADMIN', 'OPERATIONS', 'FINANCE');

-- CreateTable
CREATE TABLE "Destination" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "countryCodes" TEXT[],
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Destination_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProviderProduct" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "productCode" TEXT NOT NULL,
    "destinationId" UUID NOT NULL,
    "type" "ProductType" NOT NULL,
    "netPriceUsd" DECIMAL(12,2) NOT NULL,
    "usageDays" INTEGER NOT NULL,
    "validityDays" INTEGER NOT NULL,
    "dataGb" INTEGER,
    "isUnlimited" BOOLEAN NOT NULL,
    "cardType" TEXT,
    "onSale" BOOLEAN NOT NULL DEFAULT true,
    "raw" JSONB NOT NULL,
    "lastSyncedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProviderProduct_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProviderCostChange" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "productId" UUID NOT NULL,
    "oldUsd" DECIMAL(12,2) NOT NULL,
    "newUsd" DECIMAL(12,2) NOT NULL,
    "detectedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProviderCostChange_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChannelConfig" (
    "channel" "Channel" NOT NULL,
    "maxTiers" INTEGER NOT NULL,
    "maxVariations" INTEGER,
    "maxPriceRatio" DECIMAL(12,6),
    "estimatedFeePct" DECIMAL(12,6) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ChannelConfig_pkey" PRIMARY KEY ("channel")
);

-- CreateTable
CREATE TABLE "Listing" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "channel" "Channel" NOT NULL,
    "destinationId" UUID NOT NULL,
    "productType" "ProductType" NOT NULL,
    "title" TEXT NOT NULL,
    "tier1Name" TEXT NOT NULL,
    "tier2Name" TEXT NOT NULL,
    "status" "ListingStatus" NOT NULL DEFAULT 'DRAFT',
    "limitBreach" BOOLEAN NOT NULL DEFAULT false,
    "externalItemId" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Listing_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ListingOption" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "listingId" UUID NOT NULL,
    "tier" SMALLINT NOT NULL,
    "label" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ListingOption_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ListingVariation" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "listingId" UUID NOT NULL,
    "channel" "Channel" NOT NULL,
    "productId" UUID NOT NULL,
    "option1Id" UUID NOT NULL,
    "option2Id" UUID NOT NULL,
    "sku" TEXT NOT NULL,
    "externalSkuId" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "lastPushedPriceMyr" DECIMAL(12,2),
    "pushStatus" "PushStatus" NOT NULL DEFAULT 'PENDING',
    "pushError" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ListingVariation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChannelPrice" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "channel" "Channel" NOT NULL,
    "productId" UUID NOT NULL,
    "overrideMyr" DECIMAL(12,2) NOT NULL,
    "setById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ChannelPrice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PricingSetting" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "markup" DECIMAL(12,6) NOT NULL,
    "usdMyrRate" DECIMAL(12,6) NOT NULL,
    "effectiveFrom" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PricingSetting_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Order" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "channel" "Channel" NOT NULL,
    "externalOrderId" TEXT NOT NULL,
    "status" "OrderStatus" NOT NULL DEFAULT 'PENDING_PAYMENT',
    "buyerName" TEXT,
    "buyerEmail" TEXT,
    "grossMyr" DECIMAL(12,2) NOT NULL,
    "usdMyrRate" DECIMAL(12,6) NOT NULL,
    "orderedAt" TIMESTAMPTZ(3) NOT NULL,
    "paidAt" TIMESTAMPTZ(3),
    "accessTokenHash" TEXT,
    "attentionReason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderItem" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "orderId" UUID NOT NULL,
    "externalLineId" TEXT NOT NULL,
    "variationId" UUID,
    "productId" UUID,
    "titleSnapshot" TEXT NOT NULL,
    "unitPriceMyr" DECIMAL(12,2) NOT NULL,
    "quantity" INTEGER NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EsimUnit" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "orderItemId" UUID NOT NULL,
    "unitIndex" INTEGER NOT NULL,
    "status" "UnitStatus" NOT NULL DEFAULT 'PENDING',
    "deliveredAt" TIMESTAMPTZ(3),
    "deliveryHold" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EsimUnit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EsimPurchase" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "unitId" UUID NOT NULL,
    "attemptNo" INTEGER NOT NULL DEFAULT 1,
    "idempotencyKey" TEXT NOT NULL,
    "channelOrderNo" TEXT NOT NULL,
    "status" "PurchaseStatus" NOT NULL DEFAULT 'CREATED',
    "costUsd" DECIMAL(12,2) NOT NULL,
    "providerOrderNo" TEXT,
    "iccid" TEXT,
    "qrCode" TEXT,
    "imsi" TEXT,
    "orderStatus" TEXT,
    "orderStatusAt" TIMESTAMPTZ(3),
    "profileState" TEXT,
    "profileStateAt" TIMESTAMPTZ(3),
    "activatedAt" TIMESTAMPTZ(3),
    "latestActivationTime" TIMESTAMPTZ(3),
    "failureCode" TEXT,
    "submittedAt" TIMESTAMPTZ(3),
    "resolvedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EsimPurchase_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DeliveryAttempt" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "unitId" UUID NOT NULL,
    "medium" "DeliveryMedium" NOT NULL,
    "status" "DeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "sentAt" TIMESTAMPTZ(3),
    "error" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeliveryAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Refund" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "orderId" UUID NOT NULL,
    "channel" "Channel" NOT NULL,
    "externalRefundId" TEXT,
    "requestKey" TEXT,
    "status" "RefundStatus" NOT NULL DEFAULT 'REQUESTED',
    "reason" TEXT NOT NULL,
    "requestedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedById" UUID,
    "decidedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Refund_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RefundLine" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "refundId" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "orderItemId" UUID NOT NULL,
    "unitId" UUID,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "usageAtRequest" "UsageAtRequest" NOT NULL DEFAULT 'UNKNOWN',
    "buyerRefundMyr" DECIMAL(12,2),
    "providerCreditUsd" DECIMAL(12,2),
    "creditStatus" "CreditStatus" NOT NULL,
    "creditRecordedById" UUID,
    "terminationResult" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RefundLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SettlementEntry" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "orderId" UUID NOT NULL,
    "orderItemId" UUID,
    "source" "IntegrationSource" NOT NULL,
    "externalId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "amountMyr" DECIMAL(12,2) NOT NULL,
    "occurredAt" TIMESTAMPTZ(3) NOT NULL,
    "fetchedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SettlementEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderItemFinance" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "orderItemId" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "orderDate" DATE NOT NULL,
    "channel" "Channel" NOT NULL,
    "destinationId" UUID,
    "productId" UUID,
    "earnedMyr" DECIMAL(12,2) NOT NULL,
    "costMyr" DECIMAL(12,2) NOT NULL,
    "providerCreditMyr" DECIMAL(12,2) NOT NULL,
    "buyerRefundMyr" DECIMAL(12,2) NOT NULL,
    "profitMyr" DECIMAL(12,2) NOT NULL,
    "state" "FinanceState" NOT NULL DEFAULT 'ESTIMATED',
    "computedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderItemFinance_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InboundEvent" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "source" "IntegrationSource" NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "processedAt" TIMESTAMPTZ(3),
    "error" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InboundEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OutboxEvent" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "type" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "claimedUntil" TIMESTAMPTZ(3),
    "publishedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IntegrationToken" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "source" "IntegrationSource" NOT NULL,
    "accessTokenEncrypted" TEXT NOT NULL,
    "refreshTokenEncrypted" TEXT,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IntegrationToken_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SyncCursor" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "source" TEXT NOT NULL,
    "lastPolledAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SyncCursor_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "User" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "role" "Role" NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Session" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "userId" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Session_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuditLog" (
    "id" UUID NOT NULL DEFAULT uuid_v7(),
    "actorId" UUID,
    "action" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Destination_code_key" ON "Destination"("code");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderProduct_productCode_key" ON "ProviderProduct"("productCode");

-- CreateIndex
CREATE INDEX "ProviderProduct_destinationId_type_usageDays_idx" ON "ProviderProduct"("destinationId", "type", "usageDays");

-- CreateIndex
CREATE INDEX "ProviderCostChange_productId_detectedAt_idx" ON "ProviderCostChange"("productId", "detectedAt");

-- CreateIndex
CREATE INDEX "Listing_channel_status_id_idx" ON "Listing"("channel", "status", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Listing_channel_externalItemId_key" ON "Listing"("channel", "externalItemId");

-- CreateIndex
CREATE UNIQUE INDEX "Listing_id_channel_key" ON "Listing"("id", "channel");

-- CreateIndex
CREATE UNIQUE INDEX "ListingOption_listingId_tier_label_key" ON "ListingOption"("listingId", "tier", "label");

-- CreateIndex
CREATE UNIQUE INDEX "ListingOption_listingId_tier_position_key" ON "ListingOption"("listingId", "tier", "position");

-- CreateIndex
CREATE UNIQUE INDEX "ListingOption_id_listingId_key" ON "ListingOption"("id", "listingId");

-- CreateIndex
CREATE UNIQUE INDEX "ListingVariation_sku_key" ON "ListingVariation"("sku");

-- CreateIndex
CREATE INDEX "ListingVariation_productId_idx" ON "ListingVariation"("productId");

-- CreateIndex
CREATE INDEX "ListingVariation_option1Id_idx" ON "ListingVariation"("option1Id");

-- CreateIndex
CREATE INDEX "ListingVariation_option2Id_idx" ON "ListingVariation"("option2Id");

-- CreateIndex
CREATE UNIQUE INDEX "ListingVariation_listingId_option1Id_option2Id_key" ON "ListingVariation"("listingId", "option1Id", "option2Id");

-- CreateIndex
CREATE UNIQUE INDEX "ListingVariation_id_productId_key" ON "ListingVariation"("id", "productId");

-- CreateIndex
CREATE UNIQUE INDEX "ChannelPrice_channel_productId_key" ON "ChannelPrice"("channel", "productId");

-- CreateIndex
CREATE UNIQUE INDEX "Order_accessTokenHash_key" ON "Order"("accessTokenHash");

-- CreateIndex
CREATE INDEX "Order_orderedAt_id_idx" ON "Order"("orderedAt", "id");

-- CreateIndex
CREATE INDEX "Order_channel_orderedAt_id_idx" ON "Order"("channel", "orderedAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Order_channel_externalOrderId_key" ON "Order"("channel", "externalOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "Order_id_channel_key" ON "Order"("id", "channel");

-- CreateIndex
CREATE INDEX "OrderItem_productId_idx" ON "OrderItem"("productId");

-- CreateIndex
CREATE INDEX "OrderItem_variationId_idx" ON "OrderItem"("variationId");

-- CreateIndex
CREATE UNIQUE INDEX "OrderItem_orderId_externalLineId_key" ON "OrderItem"("orderId", "externalLineId");

-- CreateIndex
CREATE UNIQUE INDEX "OrderItem_id_orderId_key" ON "OrderItem"("id", "orderId");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_orderItemId_unitIndex_key" ON "EsimUnit"("orderItemId", "unitIndex");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_id_orderItemId_key" ON "EsimUnit"("id", "orderItemId");

-- CreateIndex
CREATE UNIQUE INDEX "EsimPurchase_idempotencyKey_key" ON "EsimPurchase"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "EsimPurchase_channelOrderNo_key" ON "EsimPurchase"("channelOrderNo");

-- CreateIndex
CREATE UNIQUE INDEX "EsimPurchase_providerOrderNo_key" ON "EsimPurchase"("providerOrderNo");

-- CreateIndex
CREATE UNIQUE INDEX "EsimPurchase_iccid_key" ON "EsimPurchase"("iccid");

-- CreateIndex
CREATE UNIQUE INDEX "EsimPurchase_unitId_attemptNo_key" ON "EsimPurchase"("unitId", "attemptNo");

-- CreateIndex
CREATE INDEX "DeliveryAttempt_unitId_createdAt_idx" ON "DeliveryAttempt"("unitId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Refund_requestKey_key" ON "Refund"("requestKey");

-- CreateIndex
CREATE INDEX "Refund_orderId_idx" ON "Refund"("orderId");

-- CreateIndex
CREATE INDEX "Refund_status_requestedAt_id_idx" ON "Refund"("status", "requestedAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Refund_channel_externalRefundId_key" ON "Refund"("channel", "externalRefundId");

-- CreateIndex
CREATE UNIQUE INDEX "Refund_id_orderId_key" ON "Refund"("id", "orderId");

-- CreateIndex
CREATE INDEX "RefundLine_refundId_idx" ON "RefundLine"("refundId");

-- CreateIndex
CREATE INDEX "RefundLine_orderItemId_idx" ON "RefundLine"("orderItemId");

-- CreateIndex
CREATE INDEX "SettlementEntry_orderId_idx" ON "SettlementEntry"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "SettlementEntry_source_externalId_key" ON "SettlementEntry"("source", "externalId");

-- CreateIndex
CREATE UNIQUE INDEX "OrderItemFinance_orderItemId_key" ON "OrderItemFinance"("orderItemId");

-- CreateIndex
CREATE INDEX "OrderItemFinance_orderId_idx" ON "OrderItemFinance"("orderId");

-- CreateIndex
CREATE INDEX "OrderItemFinance_orderDate_channel_destinationId_idx" ON "OrderItemFinance"("orderDate", "channel", "destinationId");

-- CreateIndex
CREATE INDEX "OrderItemFinance_productId_orderDate_idx" ON "OrderItemFinance"("productId", "orderDate");

-- CreateIndex
CREATE INDEX "InboundEvent_processedAt_idx" ON "InboundEvent"("processedAt");

-- CreateIndex
CREATE UNIQUE INDEX "InboundEvent_source_dedupeKey_key" ON "InboundEvent"("source", "dedupeKey");

-- CreateIndex
CREATE INDEX "OutboxEvent_publishedAt_idx" ON "OutboxEvent"("publishedAt");

-- CreateIndex
CREATE UNIQUE INDEX "IntegrationToken_source_key" ON "IntegrationToken"("source");

-- CreateIndex
CREATE UNIQUE INDEX "SyncCursor_source_key" ON "SyncCursor"("source");

-- CreateIndex
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

-- CreateIndex
CREATE UNIQUE INDEX "Session_tokenHash_key" ON "Session"("tokenHash");

-- CreateIndex
CREATE INDEX "Session_userId_idx" ON "Session"("userId");

-- CreateIndex
CREATE INDEX "Session_expiresAt_idx" ON "Session"("expiresAt");

-- CreateIndex
CREATE INDEX "AuditLog_entity_entityId_createdAt_idx" ON "AuditLog"("entity", "entityId", "createdAt");

-- CreateIndex
CREATE INDEX "AuditLog_createdAt_id_idx" ON "AuditLog"("createdAt", "id");

-- AddForeignKey
ALTER TABLE "ProviderProduct" ADD CONSTRAINT "ProviderProduct_destinationId_fkey" FOREIGN KEY ("destinationId") REFERENCES "Destination"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderCostChange" ADD CONSTRAINT "ProviderCostChange_productId_fkey" FOREIGN KEY ("productId") REFERENCES "ProviderProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Listing" ADD CONSTRAINT "Listing_destinationId_fkey" FOREIGN KEY ("destinationId") REFERENCES "Destination"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ListingOption" ADD CONSTRAINT "ListingOption_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "Listing"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ListingVariation" ADD CONSTRAINT "ListingVariation_listingId_channel_fkey" FOREIGN KEY ("listingId", "channel") REFERENCES "Listing"("id", "channel") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ListingVariation" ADD CONSTRAINT "ListingVariation_productId_fkey" FOREIGN KEY ("productId") REFERENCES "ProviderProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ListingVariation" ADD CONSTRAINT "ListingVariation_option1Id_listingId_fkey" FOREIGN KEY ("option1Id", "listingId") REFERENCES "ListingOption"("id", "listingId") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "ListingVariation" ADD CONSTRAINT "ListingVariation_option2Id_listingId_fkey" FOREIGN KEY ("option2Id", "listingId") REFERENCES "ListingOption"("id", "listingId") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "ChannelPrice" ADD CONSTRAINT "ChannelPrice_productId_fkey" FOREIGN KEY ("productId") REFERENCES "ProviderProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChannelPrice" ADD CONSTRAINT "ChannelPrice_setById_fkey" FOREIGN KEY ("setById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PricingSetting" ADD CONSTRAINT "PricingSetting_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_variationId_productId_fkey" FOREIGN KEY ("variationId", "productId") REFERENCES "ListingVariation"("id", "productId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "ProviderProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EsimUnit" ADD CONSTRAINT "EsimUnit_orderItemId_fkey" FOREIGN KEY ("orderItemId") REFERENCES "OrderItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EsimPurchase" ADD CONSTRAINT "EsimPurchase_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "EsimUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeliveryAttempt" ADD CONSTRAINT "DeliveryAttempt_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "EsimUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_orderId_channel_fkey" FOREIGN KEY ("orderId", "channel") REFERENCES "Order"("id", "channel") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RefundLine" ADD CONSTRAINT "RefundLine_refundId_orderId_fkey" FOREIGN KEY ("refundId", "orderId") REFERENCES "Refund"("id", "orderId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "RefundLine" ADD CONSTRAINT "RefundLine_orderItemId_orderId_fkey" FOREIGN KEY ("orderItemId", "orderId") REFERENCES "OrderItem"("id", "orderId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "RefundLine" ADD CONSTRAINT "RefundLine_unitId_orderItemId_fkey" FOREIGN KEY ("unitId", "orderItemId") REFERENCES "EsimUnit"("id", "orderItemId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "RefundLine" ADD CONSTRAINT "RefundLine_creditRecordedById_fkey" FOREIGN KEY ("creditRecordedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SettlementEntry" ADD CONSTRAINT "SettlementEntry_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SettlementEntry" ADD CONSTRAINT "SettlementEntry_orderItemId_orderId_fkey" FOREIGN KEY ("orderItemId", "orderId") REFERENCES "OrderItem"("id", "orderId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "OrderItemFinance" ADD CONSTRAINT "OrderItemFinance_orderItemId_orderId_fkey" FOREIGN KEY ("orderItemId", "orderId") REFERENCES "OrderItem"("id", "orderId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "OrderItemFinance" ADD CONSTRAINT "OrderItemFinance_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItemFinance" ADD CONSTRAINT "OrderItemFinance_destinationId_fkey" FOREIGN KEY ("destinationId") REFERENCES "Destination"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItemFinance" ADD CONSTRAINT "OrderItemFinance_productId_fkey" FOREIGN KEY ("productId") REFERENCES "ProviderProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Session" ADD CONSTRAINT "Session_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Everything below is written by hand. Prisma can't express the checks, and ignores both them
-- and the partial indexes when comparing, so `migrate dev` leaves them alone.

-- Partial unique indexes
CREATE UNIQUE INDEX "ListingVariation_channel_productId_active_key"
  ON "ListingVariation" ("channel", "productId") WHERE "active";

CREATE UNIQUE INDEX "EsimPurchase_unitId_live_key"
  ON "EsimPurchase" ("unitId") WHERE "status" NOT IN ('FAILED', 'SURPLUS', 'CANCELLED');

CREATE UNIQUE INDEX "RefundLine_unitId_active_key"
  ON "RefundLine" ("unitId") WHERE "active";

-- Partial indexes: small, because finished rows leave them
CREATE INDEX "ListingVariation_listingId_unsynced_idx"
  ON "ListingVariation" ("listingId") WHERE "pushStatus" <> 'SYNCED';

CREATE INDEX "Order_id_needs_attention_idx"
  ON "Order" ("id") WHERE "status" = 'NEEDS_ATTENTION';

CREATE INDEX "EsimUnit_status_updatedAt_open_idx"
  ON "EsimUnit" ("status", "updatedAt") WHERE "status" IN ('PENDING', 'PURCHASING', 'ISSUED');

CREATE INDEX "EsimPurchase_status_submittedAt_open_idx"
  ON "EsimPurchase" ("status", "submittedAt") WHERE "status" IN ('CREATED', 'SUBMITTED');

CREATE INDEX "RefundLine_id_credit_pending_idx"
  ON "RefundLine" ("id") WHERE "creditStatus" = 'PENDING';

CREATE INDEX "InboundEvent_createdAt_unprocessed_idx"
  ON "InboundEvent" ("createdAt") WHERE "processedAt" IS NULL;

CREATE INDEX "OutboxEvent_createdAt_unpublished_idx"
  ON "OutboxEvent" ("createdAt") WHERE "publishedAt" IS NULL;

-- Prisma creates list columns as nullable and ignores this when comparing.
ALTER TABLE "Destination" ALTER COLUMN "countryCodes" SET NOT NULL;

-- Checks. A null passes. Settlement amounts, earnings and profit have none: they can be negative.
ALTER TABLE "ProviderProduct"
  ADD CONSTRAINT "ProviderProduct_netPriceUsd_check" CHECK ("netPriceUsd" >= 0),
  ADD CONSTRAINT "ProviderProduct_usageDays_check" CHECK ("usageDays" > 0),
  ADD CONSTRAINT "ProviderProduct_validityDays_check" CHECK ("validityDays" > 0),
  ADD CONSTRAINT "ProviderProduct_isUnlimited_check" CHECK ("isUnlimited" = ("dataGb" IS NULL));

ALTER TABLE "ProviderCostChange"
  ADD CONSTRAINT "ProviderCostChange_oldUsd_check" CHECK ("oldUsd" >= 0),
  ADD CONSTRAINT "ProviderCostChange_newUsd_check" CHECK ("newUsd" >= 0);

ALTER TABLE "ChannelConfig"
  ADD CONSTRAINT "ChannelConfig_maxPriceRatio_check" CHECK ("maxPriceRatio" >= 1),
  ADD CONSTRAINT "ChannelConfig_estimatedFeePct_check"
    CHECK ("estimatedFeePct" >= 0 AND "estimatedFeePct" <= 100);

ALTER TABLE "ListingOption"
  ADD CONSTRAINT "ListingOption_tier_check" CHECK ("tier" IN (1, 2));

ALTER TABLE "ListingVariation"
  ADD CONSTRAINT "ListingVariation_lastPushedPriceMyr_check" CHECK ("lastPushedPriceMyr" >= 0),
  ADD CONSTRAINT "ListingVariation_options_check" CHECK ("option1Id" <> "option2Id");

ALTER TABLE "ChannelPrice"
  ADD CONSTRAINT "ChannelPrice_overrideMyr_check" CHECK ("overrideMyr" >= 0);

ALTER TABLE "PricingSetting"
  ADD CONSTRAINT "PricingSetting_markup_check" CHECK ("markup" > 0),
  ADD CONSTRAINT "PricingSetting_usdMyrRate_check" CHECK ("usdMyrRate" > 0);

ALTER TABLE "Order"
  ADD CONSTRAINT "Order_grossMyr_check" CHECK ("grossMyr" >= 0),
  ADD CONSTRAINT "Order_usdMyrRate_check" CHECK ("usdMyrRate" > 0);

ALTER TABLE "OrderItem"
  ADD CONSTRAINT "OrderItem_unitPriceMyr_check" CHECK ("unitPriceMyr" >= 0),
  ADD CONSTRAINT "OrderItem_quantity_check" CHECK ("quantity" > 0),
  -- The foreign key on the pair is skipped when productId is null, so this closes that gap.
  ADD CONSTRAINT "OrderItem_variationId_check"
    CHECK ("variationId" IS NULL OR "productId" IS NOT NULL);

ALTER TABLE "EsimUnit"
  ADD CONSTRAINT "EsimUnit_unitIndex_check" CHECK ("unitIndex" > 0);

ALTER TABLE "EsimPurchase"
  ADD CONSTRAINT "EsimPurchase_attemptNo_check" CHECK ("attemptNo" > 0),
  ADD CONSTRAINT "EsimPurchase_costUsd_check" CHECK ("costUsd" >= 0);

ALTER TABLE "RefundLine"
  ADD CONSTRAINT "RefundLine_buyerRefundMyr_check" CHECK ("buyerRefundMyr" >= 0),
  ADD CONSTRAINT "RefundLine_providerCreditUsd_check" CHECK ("providerCreditUsd" >= 0),
  -- Keeps "not recorded yet" (null) apart from "recorded as 0".
  ADD CONSTRAINT "RefundLine_creditStatus_check"
    CHECK (("creditStatus" = 'RECORDED') = ("providerCreditUsd" IS NOT NULL)),
  -- The unique index on active units ignores nulls, so without this one unit could be credited
  -- twice through lines that don't name it.
  ADD CONSTRAINT "RefundLine_recorded_unitId_check"
    CHECK ("creditStatus" <> 'RECORDED' OR "unitId" IS NOT NULL);

ALTER TABLE "OrderItemFinance"
  ADD CONSTRAINT "OrderItemFinance_costMyr_check" CHECK ("costMyr" >= 0),
  ADD CONSTRAINT "OrderItemFinance_providerCreditMyr_check" CHECK ("providerCreditMyr" >= 0),
  ADD CONSTRAINT "OrderItemFinance_buyerRefundMyr_check" CHECK ("buyerRefundMyr" >= 0),
  ADD CONSTRAINT "OrderItemFinance_profitMyr_check"
    CHECK ("profitMyr" = "earnedMyr" - "costMyr" + "providerCreditMyr");

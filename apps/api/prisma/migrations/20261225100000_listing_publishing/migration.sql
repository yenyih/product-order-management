-- Whether the marketplace has taken over what we last did with a listing, apart from its prices.
ALTER TABLE "Listing"
  ADD COLUMN "marketplaceStatus" "PushStatus",
  ADD COLUMN "marketplaceError" TEXT,
  ADD COLUMN "marketplaceFailingSince" TIMESTAMPTZ(3);

UPDATE "Listing" SET "marketplaceStatus" = 'SYNCED' WHERE channel <> 'WEBSITE' AND status = 'LIVE';

-- For the sweep: small, because finished rows leave it.
CREATE INDEX "Listing_id_marketplace_pending_idx"
  ON "Listing" ("id") WHERE "marketplaceStatus" = 'PENDING';

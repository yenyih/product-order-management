-- What was published stays, as orders refer to it: it is marked as removed instead of deleted.
ALTER TABLE "ListingOption" ADD COLUMN "removedAt" TIMESTAMPTZ(3);
ALTER TABLE "ListingVariation"
  ADD COLUMN "publishedAt" TIMESTAMPTZ(3),
  ADD COLUMN "removedAt" TIMESTAMPTZ(3);

-- Until now, everything was live from the start.
UPDATE "ListingVariation" SET "publishedAt" = "createdAt";

ALTER TABLE "ListingVariation"
  ADD CONSTRAINT "ListingVariation_removedAt_check" CHECK (NOT ("active" AND "removedAt" IS NOT NULL));

-- Removed rows don't take up a place.
DROP INDEX "ListingOption_listingId_tier_position_key";
CREATE UNIQUE INDEX "ListingOption_listingId_tier_position_current_key"
  ON "ListingOption" ("listingId", "tier", "position") WHERE "removedAt" IS NULL;
DROP INDEX "ListingVariation_listingId_option1Id_option2Id_key";
CREATE UNIQUE INDEX "ListingVariation_listingId_options_current_key"
  ON "ListingVariation" ("listingId", "option1Id", "option2Id") WHERE "removedAt" IS NULL;

-- One row for a product in a listing, which it gets back when it is added again.
CREATE UNIQUE INDEX "ListingVariation_listingId_productId_key"
  ON "ListingVariation" ("listingId", "productId");

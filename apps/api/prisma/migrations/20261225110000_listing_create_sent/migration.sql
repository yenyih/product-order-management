-- When the marketplace was last asked to create the item of a listing.
ALTER TABLE "Listing" ADD COLUMN "createSentAt" TIMESTAMPTZ(3);

-- Nobody noted it so far. Those that may have been sent count as sent now, so that none is created
-- a second time before a lookup had ten minutes to show the first.
UPDATE "Listing" SET "createSentAt" = now()
WHERE channel <> 'WEBSITE' AND status <> 'LIVE' AND "marketplaceStatus" IS NOT NULL;

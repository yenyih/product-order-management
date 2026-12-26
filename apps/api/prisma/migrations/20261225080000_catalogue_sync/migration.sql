-- The daily sync takes a product off sale once it was missing for 20 hours.
ALTER TABLE "ProviderProduct" ADD COLUMN "missingSince" TIMESTAMPTZ(3);

-- It is tried again an hour after it failed.
ALTER TABLE "SyncCursor" ADD COLUMN "failedAt" TIMESTAMPTZ(3);

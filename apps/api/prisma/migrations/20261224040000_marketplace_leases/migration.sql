ALTER TABLE "IntegrationToken" ADD COLUMN "renewingUntil" TIMESTAMPTZ(3), ADD COLUMN "renewalError" TEXT;
ALTER TABLE "SyncCursor" ADD COLUMN "leasedUntil" TIMESTAMPTZ(3);

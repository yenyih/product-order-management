-- The marketplace refused to create the item because it exists, and no lookup has shown it since.
ALTER TABLE "Listing" ADD COLUMN "isSaidToExist" BOOLEAN NOT NULL DEFAULT false;

-- One job sends the prices of a listing at a time, and gives up after 24 hours without an answer.
ALTER TABLE "Listing"
  ADD COLUMN "pushLeasedUntil" TIMESTAMPTZ(3),
  ADD COLUMN "pushFailingSince" TIMESTAMPTZ(3);

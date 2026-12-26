-- For the sweep that tells marketplaces about delivered orders. It goes by the units, so an order
-- counts whatever its status is.
DROP INDEX "Order_id_unconfirmed_idx";
CREATE INDEX "Order_id_unconfirmed_idx" ON "Order" ("id")
  WHERE "channel" <> 'WEBSITE' AND "channelConfirmedAt" IS NULL AND "cancelledAt" IS NULL;

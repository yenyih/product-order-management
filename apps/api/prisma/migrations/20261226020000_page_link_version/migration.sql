-- Part of the token in the link to an order's page. A higher one ends the links from before; 0 gives
-- the link that orders have had so far. The constant default needs no rewrite.
ALTER TABLE "Order" ADD COLUMN "pageLinkVersion" INTEGER NOT NULL DEFAULT 0;

-- How many units of a line the marketplace cancelled while the others go on. A line that is
-- cancelled as a whole has its own time for that. The constant default needs no rewrite.
ALTER TABLE "OrderItem" ADD COLUMN "cancelledQuantity" INTEGER NOT NULL DEFAULT 0,
  ADD CONSTRAINT "OrderItem_unitsLeft_check"
    CHECK ("cancelledQuantity" >= 0 AND "cancelledQuantity" < "quantity");

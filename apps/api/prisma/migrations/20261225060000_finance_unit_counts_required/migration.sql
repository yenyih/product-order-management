-- A row without its counts fails from now on, instead of passing as 0 units.
ALTER TABLE "OrderItemFinance"
  ALTER COLUMN "unitsSold" DROP DEFAULT,
  ALTER COLUMN "unitsRefunded" DROP DEFAULT;

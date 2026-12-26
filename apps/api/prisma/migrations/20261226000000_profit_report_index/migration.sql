-- The profit report counts orders. Here they are in the order in which it groups them, with all that
-- it needs to know about each, so that it neither sorts for that nor reads the table. Building it
-- takes 0.3 s for 480,000 rows, and changes of profit wait meanwhile.
CREATE INDEX "OrderItemFinance_profit_report_idx" ON "OrderItemFinance"
  ("orderDate", "orderId", "destinationId", channel, state, "unitsSold");

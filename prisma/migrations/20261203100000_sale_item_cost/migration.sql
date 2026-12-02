-- What the stock sold on a line cost, so farm profit can subtract it. Null = unknown (item never bought).
ALTER TABLE "SaleItem" ADD COLUMN "cost_total" DECIMAL(12,2);

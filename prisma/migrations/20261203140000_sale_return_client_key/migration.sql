-- A return resent by the web client (double click, two tabs, network resend) carries the same client_key; the unique
-- index lets the second save collide and return the first row instead of putting the stock back twice.
ALTER TABLE "SaleReturn" ADD COLUMN "client_key" TEXT;

CREATE UNIQUE INDEX "SaleReturn_client_key_key" ON "SaleReturn"("client_key");

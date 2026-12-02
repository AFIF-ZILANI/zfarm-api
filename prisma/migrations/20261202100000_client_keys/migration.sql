-- A sale, bird sale or payment resent by the web client (double click, two tabs, network resend) carries the same
-- client_key; the unique index lets the second save collide and return the first row instead of writing another.
ALTER TABLE "Sale" ADD COLUMN "client_key" TEXT;
ALTER TABLE "BirdSale" ADD COLUMN "client_key" TEXT;
ALTER TABLE "Payment" ADD COLUMN "client_key" TEXT;

CREATE UNIQUE INDEX "Sale_client_key_key" ON "Sale"("client_key");
CREATE UNIQUE INDEX "BirdSale_client_key_key" ON "BirdSale"("client_key");
CREATE UNIQUE INDEX "Payment_client_key_key" ON "Payment"("client_key");

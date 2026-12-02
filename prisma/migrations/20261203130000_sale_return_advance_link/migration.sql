-- A "keep as advance" return names the CustomerPayment holding the advance, so it cannot be removed.
-- AlterTable
ALTER TABLE "SaleReturn" ADD COLUMN     "advance_payment_id" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "SaleReturn_advance_payment_id_key" ON "SaleReturn"("advance_payment_id");

-- AddForeignKey
ALTER TABLE "SaleReturn" ADD CONSTRAINT "SaleReturn_advance_payment_id_fkey" FOREIGN KEY ("advance_payment_id") REFERENCES "CustomerPayment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Sale returns and cancel (docs/superpowers/specs/2026-12-02-regular-sales-cycle-design.md §5).
-- CreateEnum
CREATE TYPE "SaleStatus" AS ENUM ('ACTIVE', 'CANCELLED');

-- AlterEnum
ALTER TYPE "PaymentRefType" ADD VALUE 'SALE_REFUND';

-- AlterEnum
ALTER TYPE "StockReason" ADD VALUE 'SALE_RETURN';

-- AlterTable
ALTER TABLE "Sale" ADD COLUMN     "cancel_reason" TEXT,
ADD COLUMN     "cancelled_at" TIMESTAMP(3),
ADD COLUMN     "cancelled_by_id" TEXT,
ADD COLUMN     "returned_total" DECIMAL(10,2) NOT NULL DEFAULT 0,
ADD COLUMN     "status" "SaleStatus" NOT NULL DEFAULT 'ACTIVE';

-- AlterTable
ALTER TABLE "SaleItem" ADD COLUMN     "returned_quantity" DECIMAL(10,3) NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "SaleReturn" (
    "id" TEXT NOT NULL,
    "sale_id" TEXT NOT NULL,
    "return_date" TIMESTAMP(3) NOT NULL,
    "reason" TEXT NOT NULL,
    "credit" DECIMAL(10,2) NOT NULL,
    "refund" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "to_advance" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "recorded_by_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SaleReturn_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SaleReturnItem" (
    "id" TEXT NOT NULL,
    "sale_return_id" TEXT NOT NULL,
    "sale_item_id" TEXT NOT NULL,
    "quantity" DECIMAL(10,3) NOT NULL,
    "credit" DECIMAL(10,2) NOT NULL,
    "cost_back" DECIMAL(12,2) NOT NULL,
    "stock_unit_ids" TEXT[],

    CONSTRAINT "SaleReturnItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SaleReturn_sale_id_idx" ON "SaleReturn"("sale_id");

-- CreateIndex
CREATE INDEX "SaleReturnItem_sale_return_id_idx" ON "SaleReturnItem"("sale_return_id");

-- CreateIndex
CREATE INDEX "SaleReturnItem_sale_item_id_idx" ON "SaleReturnItem"("sale_item_id");

-- AddForeignKey
ALTER TABLE "Sale" ADD CONSTRAINT "Sale_cancelled_by_id_fkey" FOREIGN KEY ("cancelled_by_id") REFERENCES "Profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SaleReturn" ADD CONSTRAINT "SaleReturn_sale_id_fkey" FOREIGN KEY ("sale_id") REFERENCES "Sale"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SaleReturn" ADD CONSTRAINT "SaleReturn_recorded_by_id_fkey" FOREIGN KEY ("recorded_by_id") REFERENCES "Profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SaleReturnItem" ADD CONSTRAINT "SaleReturnItem_sale_return_id_fkey" FOREIGN KEY ("sale_return_id") REFERENCES "SaleReturn"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SaleReturnItem" ADD CONSTRAINT "SaleReturnItem_sale_item_id_fkey" FOREIGN KEY ("sale_item_id") REFERENCES "SaleItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ── Hand-written ── a return never takes more than was sold.
ALTER TABLE "SaleItem" ADD CONSTRAINT "SaleItem_returned_sane" CHECK ("returned_quantity" >= 0 AND "returned_quantity" <= "quantity");
ALTER TABLE "Sale" ADD CONSTRAINT "Sale_returned_sane" CHECK ("returned_total" >= 0 AND "returned_total" <= "total");

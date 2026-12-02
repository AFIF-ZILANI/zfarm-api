-- Customer money: the mirror of 20261123200000_supplier_payments.
ALTER TYPE "PaymentRefType" ADD VALUE 'CUSTOMER_OPENING';
ALTER TYPE "PaymentRefType" ADD VALUE 'CUSTOMER_ADVANCE';

ALTER TABLE "Payment" ADD COLUMN "customer_payment_id" TEXT;

ALTER TABLE "Customers" ADD COLUMN "opening_date" TIMESTAMP(3),
ADD COLUMN "opening_due" DECIMAL(10,2) NOT NULL DEFAULT 0,
ADD COLUMN "opening_note" TEXT;

CREATE TABLE "CustomerPayment" (
    "id" TEXT NOT NULL,
    "customer_id" TEXT NOT NULL,
    "direction" "PaymentType" NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,
    "payment_date" TIMESTAMP(3) NOT NULL,
    "instrument_id" TEXT NOT NULL,
    "transaction_ref" TEXT,
    "note" TEXT,
    "recorded_by_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "client_key" TEXT,

    CONSTRAINT "CustomerPayment_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CustomerPayment_client_key_key" ON "CustomerPayment"("client_key");
CREATE INDEX "CustomerPayment_customer_id_payment_date_idx" ON "CustomerPayment"("customer_id", "payment_date");
CREATE INDEX "Payment_customer_payment_id_idx" ON "Payment"("customer_payment_id");

ALTER TABLE "Payment" ADD CONSTRAINT "Payment_customer_payment_id_fkey" FOREIGN KEY ("customer_payment_id") REFERENCES "CustomerPayment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CustomerPayment" ADD CONSTRAINT "CustomerPayment_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "Customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CustomerPayment" ADD CONSTRAINT "CustomerPayment_instrument_id_fkey" FOREIGN KEY ("instrument_id") REFERENCES "PaymentInstrument"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CustomerPayment" ADD CONSTRAINT "CustomerPayment_recorded_by_id_fkey" FOREIGN KEY ("recorded_by_id") REFERENCES "Profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ── Hand-written ── ref_type as text: a value added above can't be an enum literal in this transaction.
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_customer_kind_has_group" CHECK (
  "ref_type"::text NOT IN ('CUSTOMER_OPENING', 'CUSTOMER_ADVANCE') OR "customer_payment_id" IS NOT NULL
);
ALTER TABLE "CustomerPayment" ADD CONSTRAINT "CustomerPayment_amount_positive" CHECK ("amount" > 0);
ALTER TABLE "Customers" ADD CONSTRAINT "Customers_opening_sane" CHECK (
  "opening_due" >= 0 AND ("opening_due" = 0 OR "opening_date" IS NOT NULL)
);

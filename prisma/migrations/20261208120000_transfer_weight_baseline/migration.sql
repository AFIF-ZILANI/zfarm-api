-- How a transfer's birds count in each house's weight gain and FCR. Null on every existing row: they are
-- counted from the source house's weighing when it was 2 days old or less, else from the next weighing.
CREATE TYPE "TransferBaseline" AS ENUM ('LAST_WEIGHING', 'NEXT_WEIGHING');

ALTER TABLE "BatchHouseAllocation" ADD COLUMN "weight_baseline" "TransferBaseline";

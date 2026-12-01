-- Each charge records the farm days it paid, so no day is ever paid twice (batch or idle), and the idle
-- cursor lives on the asset instead of in zero marker rows.
ALTER TABLE "Asset" ADD COLUMN "idle_through" TIMESTAMP(3);
ALTER TABLE "Asset" ADD COLUMN "retired_at" TIMESTAMP(3);
ALTER TABLE "AssetDepreciation" ADD COLUMN "day_shares" JSONB NOT NULL DEFAULT '{}';

-- The idle cursor: from the last idle row (the upgrade's marker included).
UPDATE "Asset" a SET "idle_through" = (
    SELECT MAX(d."period_end") FROM "AssetDepreciation" d WHERE d."asset_id" = a."id" AND d."batch_id" IS NULL
);
-- Put away before this release: count it as put away from now.
UPDATE "Asset" SET "retired_at" = NOW() WHERE "status" = 'RETIRED';
-- The markers' job moved to idle_through.
DELETE FROM "AssetDepreciation" WHERE "batch_id" IS NULL AND "amount" = 0;

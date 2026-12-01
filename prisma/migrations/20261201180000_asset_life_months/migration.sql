-- Life in months, charged by days; idle days are a farm-level cost (AssetDepreciation with no batch).

-- Existing assets: about one two-month cycle per batch of life, for the owner to correct.
ALTER TABLE "Asset" ADD COLUMN "useful_life_months" INTEGER;
UPDATE "Asset" SET "useful_life_months" = "useful_life_batches" * 2;
ALTER TABLE "Asset" ALTER COLUMN "useful_life_months" SET NOT NULL;
ALTER TABLE "Asset" DROP COLUMN "useful_life_batches";
ALTER TABLE "Asset" ADD CONSTRAINT "Asset_life_months_pos" CHECK ("useful_life_months" > 0);

-- A batch's share of one batch-life becomes days: share x (2 months x 30.4375 days).
ALTER TABLE "AssetDepreciation" ADD COLUMN "days" DECIMAL(10,4);
UPDATE "AssetDepreciation" SET "days" = "share" * 60.875;
ALTER TABLE "AssetDepreciation" ALTER COLUMN "days" SET NOT NULL;
ALTER TABLE "AssetDepreciation" DROP COLUMN "share";
ALTER TABLE "AssetDepreciation" ALTER COLUMN "batch_id" DROP NOT NULL;
ALTER TABLE "AssetDepreciation" ADD COLUMN "period_end" TIMESTAMP(3);
-- Idle rows (no batch) say which days they covered; batch rows don't need it.
ALTER TABLE "AssetDepreciation" ADD CONSTRAINT "AssetDepreciation_idle_has_period"
    CHECK (("batch_id" IS NULL) = ("period_end" IS NOT NULL));

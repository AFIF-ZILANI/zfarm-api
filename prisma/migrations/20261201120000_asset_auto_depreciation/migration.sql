-- Assets charge batches by where they sit (or farm-wide), no usage scan needed.
ALTER TABLE "Asset" ADD COLUMN "farm_wide" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "AssetDepreciation" ADD COLUMN "share" DECIMAL(6,4) NOT NULL DEFAULT 1;

-- Unpaid cost of an asset disposed before it is paid off: a farm-level cost, on no batch.
INSERT INTO "ExpenseCategoryLookup" ("id", "code", "label", "is_active", "created_at", "updated_at")
VALUES (gen_random_uuid(), 'EQUIPMENT_WRITE_OFF', 'Equipment write-off', true, NOW(), NOW())
ON CONFLICT ("code") DO NOTHING;

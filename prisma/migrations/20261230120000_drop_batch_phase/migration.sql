-- Batch phase was never updated after creation and nothing was calculated from it.
-- (HouseType and HousePhase are separate and stay.)
ALTER TABLE "Batches" DROP COLUMN "phase";

DROP TYPE "Phase";

-- Idle counting starts now for assets that already exist: their past isn't reinterpreted (closed batches
-- never change, and old batch charges have no days to say which time they covered). A zero idle row is the
-- marker: the next idle window starts the day after its period_end. The app hides zero rows.
INSERT INTO "AssetDepreciation" ("id", "asset_id", "batch_id", "amount", "days", "period_end", "computed_at")
SELECT gen_random_uuid(), "id", NULL, 0, 0, ((NOW() AT TIME ZONE 'Asia/Dhaka')::date - 1)::timestamp, NOW()
FROM "Asset"
WHERE "status" <> 'DISPOSED';

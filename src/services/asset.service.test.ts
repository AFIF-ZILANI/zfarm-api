import { describe, test, expect, afterAll } from "bun:test";
import prisma from "@lib/db";
import { AssetService } from "./asset.service";
import { StockUnitService } from "./stock-unit.service";
import { AppError } from "@lib/app-error";
import {
    houseNumber,
    boundStockUnit,
    removeBoundStockUnit,
    provisionPrinted,
} from "@lib/test-fixtures";
import { getDefaultActorId } from "@lib/current-actor";

const createdAssetIds: string[] = [];
const createdUnitIds: string[] = [];
const createdHouseIds: string[] = [];
let fixture: Awaited<ReturnType<typeof boundStockUnit>> | undefined;

describe("AssetService", () => {
    afterAll(async () => {
        await prisma.asset.deleteMany({ where: { id: { in: createdAssetIds } } });
        await prisma.stockHouseAllocation.deleteMany({
            where: { stock_unit_id: { in: createdUnitIds } },
        });
        await prisma.stockUnit.deleteMany({ where: { id: { in: createdUnitIds } } });
        if (fixture) await removeBoundStockUnit(fixture);
        await prisma.houses.deleteMany({ where: { id: { in: createdHouseIds } } });
    });

    test("create then getById round-trips", async () => {
        const [unit] = await provisionPrinted(1);
        createdUnitIds.push(unit!.id);

        const asset = await AssetService.create({
            stock_unit_id: unit!.id,
            name: "Incubator",
            purchase_cost: 50000,
            purchase_date: new Date(),
            useful_life_months: 20,
        });
        createdAssetIds.push(asset!.id);

        const found = await AssetService.getById(asset!.id);
        expect(found.name).toBe("Incubator");
        expect(found.status).toBe("ACTIVE");
        expect(found.stock_unit.id).toBe(unit!.id);
    });

    test("stock unit relocation is recorded as a house allocation", async () => {
        const house = await prisma.houses.create({
            data: { name: "Test House", type: "BROODER", number: houseNumber() },
        });
        createdHouseIds.push(house.id);

        // relocating needs a code bound to a lot
        fixture = await boundStockUnit(await getDefaultActorId());
        const unit = { id: fixture.unitId };

        await StockUnitService.relocate(unit!.id, house.id, crypto.randomUUID());

        const asset = await AssetService.create({
            stock_unit_id: unit!.id,
            name: "Relocated Asset",
            purchase_cost: 25000,
            purchase_date: new Date(),
            useful_life_months: 15,
        });
        createdAssetIds.push(asset!.id);

        const found = await AssetService.getById(asset!.id);
        expect(found.stock_unit.id).toBe(unit!.id);

        const alloc = await prisma.stockHouseAllocation.findFirst({
            where: { stock_unit_id: unit!.id },
        });
        expect(alloc?.house_id).toBe(house.id);
    });

    test("duplicate stock_unit_id throws a conflict", async () => {
        const [unit] = await provisionPrinted(1);
        createdUnitIds.push(unit!.id);

        const first = await AssetService.create({
            stock_unit_id: unit!.id,
            name: "First Asset",
            purchase_cost: 1000,
            purchase_date: new Date(),
            useful_life_months: 5,
        });
        createdAssetIds.push(first!.id);

        await expect(
            AssetService.create({
                stock_unit_id: unit!.id,
                name: "Second Asset",
                purchase_cost: 2000,
                purchase_date: new Date(),
                useful_life_months: 5,
            }),
        ).rejects.toMatchObject({ status: 409 });
    });

    test("getById on unknown id throws not-found", async () => {
        await expect(
            AssetService.getById("00000000-0000-0000-0000-000000000000"),
        ).rejects.toBeInstanceOf(AppError);
    });

    test("setStatus transitions to RETIRED", async () => {
        const [unit] = await provisionPrinted(1);
        createdUnitIds.push(unit!.id);

        const asset = await AssetService.create({
            stock_unit_id: unit!.id,
            name: "Retirable",
            purchase_cost: 3000,
            purchase_date: new Date(),
            useful_life_months: 8,
        });
        createdAssetIds.push(asset!.id);

        const retired = await AssetService.setStatus(asset!.id, "RETIRED", await getDefaultActorId());
        expect(retired.status).toBe("RETIRED");
    });

    test("remove hard-deletes an asset with no depreciation, freeing its unit", async () => {
        const [unit] = await provisionPrinted(1);
        createdUnitIds.push(unit!.id);

        const asset = await AssetService.create({
            stock_unit_id: unit!.id,
            name: "Mis-registered Asset",
            purchase_cost: 1000,
            purchase_date: new Date(),
            useful_life_months: 5,
        });
        await AssetService.remove(asset!.id);

        expect(await prisma.asset.findUnique({ where: { id: asset!.id } })).toBeNull();
        // stock_unit_id is @unique -- the freed unit can be registered again.
        const reRegistered = await AssetService.create({
            stock_unit_id: unit!.id,
            name: "Correctly Registered Asset",
            purchase_cost: 1000,
            purchase_date: new Date(),
            useful_life_months: 5,
        });
        createdAssetIds.push(reRegistered!.id);
    });

    test("remove refuses an asset with depreciation history", async () => {
        const [unit] = await provisionPrinted(1);
        createdUnitIds.push(unit!.id);

        const asset = await AssetService.create({
            stock_unit_id: unit!.id,
            name: "Depreciated Asset",
            purchase_cost: 10000,
            purchase_date: new Date(),
            useful_life_months: 10,
        });
        createdAssetIds.push(asset!.id);

        const batch = await prisma.batches.create({
            data: {
                batch_code: `ASSET-DEL-${crypto.randomUUID()}`,
                breed: "CLASSIC",
                expected_selling_date: new Date(Date.now() + 30 * 86400_000),
                initial_chick_count: 100,
            },
        });
        await prisma.assetDepreciation.create({
            data: { asset_id: asset!.id, batch_id: batch.id, amount: 1000, days: 30 },
        });

        await expect(AssetService.remove(asset!.id)).rejects.toBeInstanceOf(AppError);
        expect(await prisma.asset.findUnique({ where: { id: asset!.id } })).not.toBeNull();

        await prisma.assetDepreciation.deleteMany({ where: { asset_id: asset!.id } });
        await prisma.weightRecords.deleteMany({ where: { batch_id: batch.id } }); // the Day-1 start weight
        await prisma.batches.delete({ where: { id: batch.id } });
    });

    test("getAll includes depreciations, getById includes depreciations with batch", async () => {
        const [unit] = await provisionPrinted(1);
        createdUnitIds.push(unit!.id);

        const asset = await AssetService.create({
            stock_unit_id: unit!.id,
            name: "Depreciation Test Asset",
            purchase_cost: 10000,
            purchase_date: new Date(),
            useful_life_months: 10,
        });
        createdAssetIds.push(asset!.id);

        // Batches has no direct profile FK (recorded_by lives on BatchHouseAllocation/MortalityLog,
        // not Batches itself) and AssetDepreciation has none either -- no profile fixture needed here.
        const batch = await prisma.batches.create({
            data: {
                batch_code: `ASSET-DEP-${crypto.randomUUID()}`,
                breed: "CLASSIC",
                expected_selling_date: new Date(Date.now() + 30 * 86400_000),
                initial_chick_count: 100,
            },
        });
        await prisma.assetDepreciation.create({
            data: { asset_id: asset!.id, batch_id: batch.id, amount: 1000, days: 30 },
        });

        const { assets } = await AssetService.getAll({ page: 1, limit: 100 });
        const listRow = assets.find((a) => a.id === asset!.id);
        expect(listRow).toBeDefined();
        expect(listRow!.depreciations.length).toBe(1);
        expect(listRow!.depreciations[0]!.amount.toString()).toBe("1000");

        const detail = await AssetService.getById(asset!.id);
        expect(detail.depreciations[0]!.batch?.batch_code).toBe(batch.batch_code);

        await prisma.assetDepreciation.deleteMany({ where: { asset_id: asset!.id } });
        await prisma.weightRecords.deleteMany({ where: { batch_id: batch.id } }); // the Day-1 start weight
        await prisma.batches.delete({ where: { id: batch.id } });
    });
});

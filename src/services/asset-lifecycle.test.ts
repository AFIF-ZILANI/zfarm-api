import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import prisma from "@lib/db";
import { AssetService } from "./asset.service";
import { StockUnitService } from "./stock-unit.service";
import { boundStockUnit, removeBoundStockUnit, provisionPrinted } from "@lib/test-fixtures";
import { getDefaultActorId } from "@lib/current-actor";
import { FinanceService } from "./finance.service";
import { checkExpensePaid, ExpenseService } from "./expense.service";

// Create / edit / retire / dispose an asset, and the book figures the web shows.
let actorId: string;
let batchIds: string[] = [];
const assetIds: string[] = [];
const unitIds: string[] = [];
const fixtures: Awaited<ReturnType<typeof boundStockUnit>>[] = [];
const houseIds: string[] = [];

async function mkAsset(extra: { farm_wide?: boolean; unitId?: string } = {}) {
    let unitId = extra.unitId;
    if (!unitId) {
        const [u] = await provisionPrinted(1);
        unitIds.push(u!.id);
        unitId = u!.id;
    }
    const a = await AssetService.create({
        stock_unit_id: unitId,
        name: "Generator",
        purchase_cost: 10000,
        purchase_date: new Date(),
        useful_life_months: 20,
        ...(extra.farm_wide !== undefined && { farm_wide: extra.farm_wide }),
    });
    assetIds.push(a.id);
    return a;
}

/** Pretend the asset was already charged: `n` closed batches of a month each, at `amount` each. */
async function charge(assetId: string, n: number, amount = 500) {
    for (let i = 0; i < n; i++) {
        const b = await prisma.batches.create({
            data: {
                batch_code: `LIFE-${crypto.randomUUID()}`,
                breed: "CLASSIC",
                expected_selling_date: new Date(Date.now() + 30 * 86400_000),
                initial_chick_count: 100,
            },
        });
        batchIds.push(b.id);
        await prisma.assetDepreciation.create({ data: { asset_id: assetId, batch_id: b.id, amount, days: 30.4375 } });
    }
}

describe("Asset lifecycle", () => {
    beforeAll(async () => {
        actorId = await getDefaultActorId();
    });

    afterAll(async () => {
        await prisma.expense.deleteMany({ where: { category: "EQUIPMENT_WRITE_OFF", OR: assetIds.map((id) => ({ remarks: { contains: id.slice(0, 8) } })) } });
        await prisma.assetDepreciation.deleteMany({ where: { asset_id: { in: assetIds } } });
        await prisma.asset.deleteMany({ where: { id: { in: assetIds } } });
        await prisma.stockUnit.deleteMany({ where: { id: { in: unitIds } } });
        for (const f of fixtures) await removeBoundStockUnit(f);
        await prisma.houses.deleteMany({ where: { id: { in: houseIds } } });
        await prisma.batches.deleteMany({ where: { id: { in: batchIds } } });
        batchIds = [];
    });

    describe("create and edit", () => {
        test("create stores farm_wide", async () => {
            const a = await mkAsset({ farm_wide: true });
            expect(a.farm_wide).toBe(true);
        });

        test("update changes the life when it is above batches used", async () => {
            const a = await mkAsset();
            await charge(a.id, 6);
            const updated = await AssetService.update(a.id, { useful_life_months: 25 });
            expect(updated.useful_life_months).toBe(25);
        });

        test("update can switch farm_wide", async () => {
            const a = await mkAsset();
            expect((await AssetService.update(a.id, { farm_wide: true })).farm_wide).toBe(true);
        });

        test("update refuses a life at or below batches used", async () => {
            const a = await mkAsset();
            await charge(a.id, 6);
            await expect(AssetService.update(a.id, { useful_life_months: 6 })).rejects.toMatchObject({
                status: 409,
                message: "This asset has already used 6 months of its life, so its life must be at least 7 months.",
            });
        });

        test("the refusal says 'month' for one", async () => {
            const a = await mkAsset();
            await charge(a.id, 1);
            await expect(AssetService.update(a.id, { useful_life_months: 1 })).rejects.toMatchObject({
                message: "This asset has already used 1 month of its life, so its life must be at least 2 months.",
            });
        });

        test("update of a disposed asset is refused", async () => {
            const a = await mkAsset();
            await AssetService.setStatus(a.id, "DISPOSED", actorId);
            await expect(AssetService.update(a.id, { useful_life_months: 30 })).rejects.toMatchObject({ status: 409 });
        });
    });

    describe("retire and dispose", () => {
        test("dispose with 4000 unpaid writes one batchless equipment write-off of 4000", async () => {
            const a = await mkAsset();
            await charge(a.id, 12); // 6000 charged
            await AssetService.setStatus(a.id, "DISPOSED", actorId);
            const rows = await prisma.expense.findMany({ where: { category: "EQUIPMENT_WRITE_OFF", remarks: { contains: a.id.slice(0, 8) } } });
            expect(rows.length).toBe(1);
            expect(rows[0]!.amount.toNumber()).toBe(4000);
            expect(rows[0]!.batch_id).toBeNull();
            expect(rows[0]!.cost_type).toBe("SHARED_CAPITAL");
            expect(rows[0]!.remarks).toContain("Generator");
        });

        test("a write-off is a cost, not a bill: it never shows as money we owe", async () => {
            const before = (await FinanceService.owed(50)).payables.total;
            const a = await mkAsset();
            await AssetService.setStatus(a.id, "DISPOSED", actorId);
            expect((await FinanceService.owed(50)).payables.total).toBe(before);
        });

        test("a write-off can't be typed in as an ordinary expense", () => {
            expect(() => checkExpensePaid({ category: "EQUIPMENT_WRITE_OFF" })).toThrow(
                "An equipment write-off is made by disposing the asset on the Assets page",
            );
        });

        test("dispose of a paid-off asset writes nothing off", async () => {
            const a = await mkAsset();
            await charge(a.id, 20);
            await AssetService.setStatus(a.id, "DISPOSED", actorId);
            expect(await prisma.expense.count({ where: { category: "EQUIPMENT_WRITE_OFF", remarks: { contains: a.id.slice(0, 8) } } })).toBe(0);
        });

        test("disposing the QR unit of a registered asset is refused: it goes through the Assets page", async () => {
            const f = await boundStockUnit(actorId);
            fixtures.push(f);
            await mkAsset({ unitId: f.unitId });
            await expect(StockUnitService.dispose(f.unitId)).rejects.toMatchObject({
                status: 409,
                message: "This is a registered asset. Dispose it on the Assets page, where you can see what gets written off.",
            });
            expect((await prisma.stockUnit.findUniqueOrThrow({ where: { id: f.unitId } })).status).toBe("BOUND");
        });

        test("disposing the asset disposes its QR unit too, and writes off once", async () => {
            const f = await boundStockUnit(actorId);
            fixtures.push(f);
            const a = await mkAsset({ unitId: f.unitId });
            await AssetService.setStatus(a.id, "DISPOSED", actorId);
            expect((await prisma.stockUnit.findUniqueOrThrow({ where: { id: f.unitId } })).status).toBe("DISPOSED");
            await expect(AssetService.setStatus(a.id, "DISPOSED", actorId)).rejects.toMatchObject({ status: 409 });
            expect(await prisma.expense.count({ where: { category: "EQUIPMENT_WRITE_OFF", remarks: { contains: a.id.slice(0, 8) } } })).toBe(1);
        });

        test("retiring at the same moment as disposing never undoes the disposal", async () => {
            const a = await mkAsset();
            await Promise.allSettled([
                AssetService.setStatus(a.id, "RETIRED", actorId),
                AssetService.setStatus(a.id, "DISPOSED", actorId),
            ]);
            expect((await AssetService.getById(a.id)).status).toBe("DISPOSED");
        });

        test("a disposed asset can't go back to active or retired", async () => {
            const a = await mkAsset();
            await AssetService.setStatus(a.id, "DISPOSED", actorId);
            await expect(AssetService.setStatus(a.id, "ACTIVE", actorId)).rejects.toMatchObject({ status: 409 });
            await expect(AssetService.setStatus(a.id, "RETIRED", actorId)).rejects.toMatchObject({ status: 409 });
        });

        test("the zero idle marker from the upgrade is invisible and doesn't block deleting", async () => {
            const a = await mkAsset();
            await prisma.assetDepreciation.create({
                data: { asset_id: a.id, amount: 0, days: 0, period_end: new Date() },
            });
            expect((await AssetService.getById(a.id)).depreciations.length).toBe(0);
            await AssetService.remove(a.id);
            expect(await prisma.asset.findUnique({ where: { id: a.id } })).toBeNull();
        });

        test("a disposed asset can't be deleted (its write-off points at it)", async () => {
            const a = await mkAsset();
            await AssetService.setStatus(a.id, "DISPOSED", actorId);
            await expect(AssetService.remove(a.id)).rejects.toMatchObject({ status: 409 });
        });

        test("a write-off isn't counted as paid in the expense summary: no money moved", async () => {
            const before = await ExpenseService.summary({ category: "EQUIPMENT_WRITE_OFF" } as never);
            const a = await mkAsset();
            await AssetService.setStatus(a.id, "DISPOSED", actorId);
            const after = await ExpenseService.summary({ category: "EQUIPMENT_WRITE_OFF" } as never);
            expect(after.total - before.total).toBe(10000);
            expect(after.paid - before.paid).toBe(0);
            expect(after.unpaid - before.unpaid).toBe(0);
        });

        test("retire writes nothing off and can be re-activated", async () => {
            const a = await mkAsset();
            await AssetService.setStatus(a.id, "RETIRED", actorId);
            expect(await prisma.expense.count({ where: { category: "EQUIPMENT_WRITE_OFF", remarks: { contains: a.id.slice(0, 8) } } })).toBe(0);
            expect((await AssetService.setStatus(a.id, "ACTIVE", actorId)).status).toBe("ACTIVE");
        });
    });

    describe("book figures", () => {
        test("getById returns book figures", async () => {
            const a = await mkAsset();
            await charge(a.id, 1);
            const found = await AssetService.getById(a.id);
            expect(found.book).toEqual({
                charged: "500.00",
                remaining: "9500.00",
                idle: "0.00",
                used_months: "1",
                paid_off: false,
                per_month: "500.00",
            });
        });

        test("getAll returns the same figures and flags a paid-off asset", async () => {
            const a = await mkAsset();
            await charge(a.id, 20);
            const { assets } = await AssetService.getAll({ page: 1, limit: 200 });
            const row = assets.find((x) => x.id === a.id);
            expect(row?.book).toEqual({
                charged: "10000.00",
                remaining: "0.00",
                idle: "0.00",
                used_months: "20",
                paid_off: true,
                per_month: "0.00",
            });
        });

        test("a stock unit read carries its purchase date for the asset form", async () => {
            const f = await boundStockUnit(actorId);
            fixtures.push(f);
            const unit = await StockUnitService.getById(f.unitId);
            expect(unit.purchase_item?.purchase?.purchase_date).toBeInstanceOf(Date);
        });
        test("asset reads say which house the equipment is in", async () => {
        const f = await boundStockUnit(actorId);
        fixtures.push(f);
        const house = await prisma.houses.create({ data: { name: "Brooder A", type: "BROODER", number: 1_000_000 + Math.floor(Math.random() * 1e9) } });
        houseIds.push(house.id);
        await StockUnitService.relocate(f.unitId, house.id, crypto.randomUUID());
        const a = await mkAsset({ unitId: f.unitId });
        expect((await AssetService.getById(a.id)).house).toEqual({ id: house.id, name: "Brooder A" });
        const { assets } = await AssetService.getAll({ page: 1, limit: 200 });
        expect(assets.find((x) => x.id === a.id)?.house?.name).toBe("Brooder A");
    });

    test("an asset in the warehouse has no house", async () => {
        const a = await mkAsset();
        expect((await AssetService.getById(a.id)).house).toBeNull();
    });
    });
});

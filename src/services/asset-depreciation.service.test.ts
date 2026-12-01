import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import prisma from "@lib/db";
import { BatchService } from "./batch.service";
import { StockUnitService } from "./stock-unit.service";
import { AssetService } from "./asset.service";
import { houseNumber, sharedWarehouseId, purgeAuditLog, provisionPrinted } from "@lib/test-fixtures";

// Assets charge closing batches by where they sit (house equipment) or farm-wide -- no usage scan.
let profileId: string;
let itemId: string;
let purchaseId: string;
const houseIds: string[] = [];
const unitIds: string[] = [];
const assetIds: string[] = [];
const batchIds: string[] = [];

async function mkHouse() {
    const h = await prisma.houses.create({
        data: { name: `Dep House ${houseNumber()}`, type: "BROODER", number: houseNumber() },
    });
    houseIds.push(h.id);
    return h.id;
}

/** An equipment unit bound to its own lot line, sitting in `houseId` (null = warehouse), registered as an asset. */
async function mkAsset(opts: { houseId: string | null; farm_wide?: boolean; purchase_date?: Date; status?: "ACTIVE" | "RETIRED" }) {
    const pi = await prisma.purchaseItem.create({
        data: {
            purchase_id: purchaseId,
            item_id: itemId,
            quantity: 1,
            unit: "UNIT",
            base_quantity: 1,
            unit_price: 10000,
            total_price: 10000,
        },
    });
    const [unit] = await provisionPrinted(1);
    unitIds.push(unit!.id);
    await StockUnitService.bind(unit!.id, { purchase_item_id: pi.id });
    const bought = opts.purchase_date ?? new Date(Date.now() - 86400_000);
    if (opts.houseId) {
        await StockUnitService.relocate(unit!.id, opts.houseId, crypto.randomUUID());
        // installed the day it was bought
        await prisma.stockHouseAllocation.updateMany({ where: { stock_unit_id: unit!.id }, data: { occurred_at: bought } });
    }
    const asset = await prisma.asset.create({
        data: {
            stock_unit_id: unit!.id,
            name: "Brooder Heater",
            purchase_cost: 10000,
            purchase_date: bought,
            useful_life_months: 20,
            farm_wide: opts.farm_wide ?? false,
            status: opts.status ?? "ACTIVE",
        },
    });
    assetIds.push(asset.id);
    return { assetId: asset.id, unitId: unit!.id };
}

/** Pretend a batch started `days` days ago (placement counts from its starting date). */
async function backdate(batchId: string, days: number) {
    await prisma.batches.update({ where: { id: batchId }, data: { starting_date: new Date(Date.now() - days * 86400_000) } });
}

// 10000 over 20 months: the first charge for n days is cost / life days x n.
const LIFE_DAYS = 20 * 30.4375;
const firstCharge = (days: number) => Math.round((10000 / LIFE_DAYS) * days * 100) / 100;

async function mkBatch(houseId: string) {
    const b = await BatchService.create({
        batch_code: `DEP-${crypto.randomUUID()}`,
        breed: "CLASSIC",
        expected_selling_date: new Date(Date.now() + 30 * 86400_000),
        initial_chick_count: 100,
        init_chicks_avg_wt: 40,
        house_id: houseId,
        recorded_by_id: profileId,
    });
    batchIds.push(b!.id);
    return b!.id;
}

const closeBatch = (id: string) =>
    BatchService.close(id, { status: "CLOSED", force: true, recorded_by_id: profileId });

const rowFor = (assetId: string, batchId: string) =>
    prisma.assetDepreciation.findUnique({ where: { asset_id_batch_id: { asset_id: assetId, batch_id: batchId } } });


describe("AssetDepreciation trigger (batch close)", () => {
    beforeAll(async () => {
        const profile = await prisma.profiles.create({
            data: { name: "Depreciation Recorder", mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`, role: "ADMIN" },
        });
        profileId = profile.id;
        const item = await prisma.item.create({
            data: {
                name: `Equipment ${crypto.randomUUID()}`,
                normalized_key: `equipment ${crypto.randomUUID()}`,
                category: "EQUIPMENT",
                unit: "UNIT",
                is_unit_tracked: true,
            },
        });
        itemId = item.id;
        const purchase = await prisma.purchase.create({
            data: {
                warehouse_id: await sharedWarehouseId(),
                purchase_date: new Date(),
                total_amount: 10000,
                paid_amount: 10000,
                due_amount: 0,
                recorded_by_id: profile.id,
            },
        });
        purchaseId = purchase.id;
    });

    afterAll(async () => {
        // Any ACTIVE asset already in this DB may have been charged to our batches too.
        await prisma.assetDepreciation.deleteMany({
            where: { OR: [{ asset_id: { in: assetIds } }, { batch_id: { in: batchIds } }] },
        });
        await prisma.asset.deleteMany({ where: { id: { in: assetIds } } });
        await prisma.stockHouseAllocation.deleteMany({ where: { stock_unit_id: { in: unitIds } } });
        await prisma.stockLedger.deleteMany({ where: { item_id: itemId } });
        await prisma.stockTransfer.deleteMany({ where: { item_id: itemId } });
        await prisma.stockUnit.deleteMany({ where: { id: { in: unitIds } } });
        await prisma.purchaseItem.deleteMany({ where: { purchase_id: purchaseId } });
        await prisma.purchase.delete({ where: { id: purchaseId } });
        await prisma.item.delete({ where: { id: itemId } });
        await prisma.batchHouseBalance.deleteMany({ where: { batch_id: { in: batchIds } } });
        await prisma.batchHouseAllocation.deleteMany({ where: { batch_id: { in: batchIds } } });
        await prisma.weightRecords.deleteMany({ where: { batch_id: { in: batchIds } } });
        await prisma.batches.deleteMany({ where: { id: { in: batchIds } } });
        await prisma.houses.deleteMany({ where: { id: { in: houseIds } } });
        await purgeAuditLog({ where: { changed_by_id: profileId } });
        await prisma.profiles.delete({ where: { id: profileId } });
    });

    test("house equipment charges the days the batch was in its house, plus the empty days before it, no scan", async () => {
        const house = await mkHouse();
        const { assetId } = await mkAsset({ houseId: house, purchase_date: new Date(Date.now() - 20 * 86400_000) });
        const batch = await mkBatch(house);
        await backdate(batch, 10);
        await closeBatch(batch);
        const row = await rowFor(assetId, batch);
        expect(row?.days.toNumber()).toBe(21); // empty 20-11 days ago (getting ready) + its own 11 days
        expect(row?.amount.toNumber()).toBe(firstCharge(21));
    });

    test("a long empty spell: the 30 days before the batch arrived are its, older days are idle", async () => {
        const house = await mkHouse();
        const { assetId } = await mkAsset({ houseId: house, purchase_date: new Date(Date.now() - 50 * 86400_000) });
        const batch = await mkBatch(house);
        await backdate(batch, 10);
        await closeBatch(batch);
        expect((await rowFor(assetId, batch))?.days.toNumber()).toBe(41); // 30 empty + its own 11
        const idle = await prisma.assetDepreciation.findMany({ where: { asset_id: assetId, batch_id: null } });
        expect(idle.length).toBe(1);
        expect(idle[0]!.days.toNumber()).toBe(10); // 50-41 days ago
    });

    test("an empty spell no batch has claimed yet isn't idle until 30 days have passed", async () => {
        const house = await mkHouse();
        const { assetId } = await mkAsset({ houseId: house, purchase_date: new Date(Date.now() - 20 * 86400_000) });
        await closeBatch(await mkBatch(await mkHouse()));
        expect(await prisma.assetDepreciation.count({ where: { asset_id: assetId } })).toBe(0);
    });

    test("idle days are posted once: the next close starts after them", async () => {
        const house = await mkHouse();
        const { assetId } = await mkAsset({ houseId: house, purchase_date: new Date(Date.now() - 60 * 86400_000) });
        const first = await mkBatch(house);
        await backdate(first, 10);
        await closeBatch(first);
        await closeBatch(await mkBatch(await mkHouse()));
        const idle = await prisma.assetDepreciation.aggregate({ where: { asset_id: assetId, batch_id: null }, _sum: { days: true } });
        expect(idle._sum.days?.toNumber()).toBe(20); // 60-41 days ago; the 30 after went to the batch
    });

    test("a SOLD batch is charged at finalize for the days the equipment was there", async () => {
        const house = await mkHouse();
        const { assetId, unitId } = await mkAsset({ houseId: house, purchase_date: new Date(Date.now() - 10 * 86400_000) });
        const batch = await mkBatch(house);
        await backdate(batch, 5);
        await BatchService.close(batch, { status: "SOLD", force: true, recorded_by_id: profileId });
        expect(await rowFor(assetId, batch)).toBeNull();
        await StockUnitService.relocate(unitId, null, crypto.randomUUID()); // cleared out on sale day
        await BatchService.finalize(batch, profileId);
        expect((await rowFor(assetId, batch))?.days.toNumber()).toBe(10); // 5 empty days before it + 5 days ago to yesterday
    });

    test("equipment moved in on the sale day pays at most that one day", async () => {
        const house = await mkHouse();
        const { assetId, unitId } = await mkAsset({ houseId: await mkHouse(), purchase_date: new Date(Date.now() - 10 * 86400_000) });
        const batch = await mkBatch(house);
        await backdate(batch, 5);
        await BatchService.close(batch, { status: "SOLD", force: true, recorded_by_id: profileId });
        await StockUnitService.relocate(unitId, house, crypto.randomUUID());
        await BatchService.finalize(batch, profileId);
        expect((await rowFor(assetId, batch))?.days.toNumber() ?? 0).toBeLessThanOrEqual(1);
    });

    test("days posted idle aren't paid again when a batch is entered with a past start date", async () => {
        const house = await mkHouse();
        const { assetId } = await mkAsset({ houseId: house, purchase_date: new Date(Date.now() - 20 * 86400_000) });
        const other = await mkBatch(await mkHouse());
        await closeBatch(other); // house empty all along: its days go idle
        const late = await mkBatch(house);
        await backdate(late, 10); // typed in late
        await closeBatch(late);
        const all = await prisma.assetDepreciation.aggregate({ where: { asset_id: assetId }, _sum: { days: true } });
        expect(all._sum.days?.toNumber()).toBe(21); // 20 days ago through today, each paid once
    });

    test("switching to whole farm doesn't re-charge days already posted idle", async () => {
        const { assetId, unitId } = await mkAsset({ houseId: null, purchase_date: new Date(Date.now() - 20 * 86400_000) });
        void unitId;
        const running = await mkBatch(await mkHouse());
        await backdate(running, 20);
        const other = await mkBatch(await mkHouse());
        await closeBatch(other); // in the warehouse: its days go idle
        await prisma.asset.update({ where: { id: assetId }, data: { farm_wide: true } });
        await closeBatch(running);
        const all = await prisma.assetDepreciation.aggregate({ where: { asset_id: assetId }, _sum: { days: true } });
        expect(all._sum.days?.toNumber()).toBeLessThanOrEqual(21);
    });

    test("a handover on the same day pays that day once", async () => {
        const house = await mkHouse();
        const { assetId } = await mkAsset({ houseId: house });
        const a = await mkBatch(house);
        await closeBatch(a);
        const b = await mkBatch(house); // moves in the day a left
        await closeBatch(b);
        const all = await prisma.assetDepreciation.aggregate({ where: { asset_id: assetId }, _sum: { days: true } });
        expect(all._sum.days?.toNumber()).toBe(2); // yesterday (bought, idle) + today, once
    });

    test("an older batch finalising after a newer close still pays its days", async () => {
        const house = await mkHouse();
        const { assetId } = await mkAsset({ houseId: house, purchase_date: new Date(Date.now() - 10 * 86400_000) });
        const a = await mkBatch(house);
        await backdate(a, 10);
        await BatchService.close(a, { status: "SOLD", force: true, recorded_by_id: profileId });
        await closeBatch(await mkBatch(await mkHouse())); // a newer batch elsewhere closes first
        await BatchService.finalize(a, profileId);
        expect((await rowFor(assetId, a))?.days.toNumber()).toBe(11);
    });

    test("retiring keeps the days a batch already used it; time put away is idle when it comes back", async () => {
        const house = await mkHouse();
        const { assetId } = await mkAsset({ houseId: house, purchase_date: new Date(Date.now() - 10 * 86400_000) });
        const batch = await mkBatch(house);
        await backdate(batch, 10);
        await AssetService.setStatus(assetId, "RETIRED", profileId);
        await prisma.asset.update({ where: { id: assetId }, data: { retired_at: new Date(Date.now() - 4 * 86400_000) } });
        await closeBatch(batch);
        expect((await rowFor(assetId, batch))?.days.toNumber()).toBe(6); // 10 days ago to 5 days ago
        await AssetService.setStatus(assetId, "ACTIVE", profileId);
        const idle = await prisma.assetDepreciation.aggregate({ where: { asset_id: assetId, batch_id: null }, _sum: { days: true } });
        expect(idle._sum.days?.toNumber()).toBe(4); // 4 days ago to yesterday, put away
    });

    test("equipment registered with an old purchase date starts idle counting from registration", async () => {
        const house = await mkHouse();
        const [unit] = await provisionPrinted(1);
        unitIds.push(unit!.id);
        const pi = await prisma.purchaseItem.create({
            data: { purchase_id: purchaseId, item_id: itemId, quantity: 1, unit: "UNIT", base_quantity: 1, unit_price: 10000, total_price: 10000 },
        });
        await StockUnitService.bind(unit!.id, { purchase_item_id: pi.id });
        await StockUnitService.relocate(unit!.id, house, crypto.randomUUID());
        const asset = await AssetService.create({
            stock_unit_id: unit!.id,
            name: "Old heater",
            purchase_cost: 10000,
            purchase_date: new Date(Date.now() - 300 * 86400_000),
            useful_life_months: 20,
        });
        assetIds.push(asset.id);
        await closeBatch(await mkBatch(await mkHouse()));
        const idle = await prisma.assetDepreciation.aggregate({ where: { asset_id: asset.id, batch_id: null }, _sum: { days: true } });
        expect(idle._sum.days?.toNumber() ?? 0).toBeLessThanOrEqual(1);
    });

    test("a batch in another house is not charged", async () => {
        const { assetId } = await mkAsset({ houseId: await mkHouse() });
        const batch = await mkBatch(await mkHouse());
        await closeBatch(batch);
        expect(await rowFor(assetId, batch)).toBeNull();
    });

    test("equipment in the warehouse is charged to no batch", async () => {
        const house = await mkHouse();
        const { assetId, unitId } = await mkAsset({ houseId: house });
        await StockUnitService.relocate(unitId, null, crypto.randomUUID());
        const batch = await mkBatch(house);
        await closeBatch(batch);
        expect(await rowFor(assetId, batch)).toBeNull();
    });

    test("an asset bought after the batch ended is not charged", async () => {
        const house = await mkHouse();
        const { assetId } = await mkAsset({ houseId: house, purchase_date: new Date(Date.now() + 86400_000) });
        const batch = await mkBatch(house);
        await closeBatch(batch);
        expect(await prisma.assetDepreciation.count({ where: { asset_id: assetId } })).toBe(0);
    });

    test("a RETIRED asset is charged nothing, not even idle", async () => {
        const house = await mkHouse();
        const { assetId } = await mkAsset({ houseId: house, status: "RETIRED", purchase_date: new Date(Date.now() - 30 * 86400_000) });
        const batch = await mkBatch(house);
        await closeBatch(batch);
        expect(await prisma.assetDepreciation.count({ where: { asset_id: assetId } })).toBe(0);
    });

    test("a paid-off asset charges nothing", async () => {
        const house = await mkHouse();
        const { assetId } = await mkAsset({ houseId: house });
        const old = await mkBatch(await mkHouse());
        await closeBatch(old);
        await prisma.assetDepreciation.deleteMany({ where: { asset_id: assetId } });
        await prisma.assetDepreciation.create({ data: { asset_id: assetId, batch_id: old, amount: 10000, days: LIFE_DAYS } });
        const batch = await mkBatch(house);
        await closeBatch(batch);
        expect(await rowFor(assetId, batch)).toBeNull();
    });

    test("an asset whose QR unit is already disposed charges nothing", async () => {
        const house = await mkHouse();
        const { assetId, unitId } = await mkAsset({ houseId: house });
        await prisma.stockUnit.update({ where: { id: unitId }, data: { status: "DISPOSED" } }); // a pre-release disposal
        const batch = await mkBatch(house);
        await closeBatch(batch);
        expect(await prisma.assetDepreciation.count({ where: { asset_id: assetId } })).toBe(0);
    });

    test("farm-wide splits each day across the batches running", async () => {
        const { assetId } = await mkAsset({ houseId: null, farm_wide: true, purchase_date: new Date(Date.now() - 20 * 86400_000) });
        const a = await mkBatch(await mkHouse());
        await backdate(a, 10);
        await mkBatch(await mkHouse()); // b runs alongside a today
        await closeBatch(a);
        const row = await rowFor(assetId, a);
        // shared with whatever else ran in this DB
        expect(row!.days.toNumber()).toBeGreaterThan(0);
        expect(row!.days.toNumber()).toBeLessThanOrEqual(21); // its 11 days, plus empty days before it if no batch ran
        expect(row!.amount.toNumber()).toBeCloseTo((10000 / LIFE_DAYS) * row!.days.toNumber(), 1);
    });

    test("two batches closing at once never charge more than the cost", async () => {
        const houseA = await mkHouse();
        const { assetId } = await mkAsset({ houseId: houseA });
        const old = await mkBatch(await mkHouse());
        await closeBatch(old);
        await prisma.assetDepreciation.deleteMany({ where: { asset_id: assetId } }); // old's close posted idle
        await prisma.assetDepreciation.create({ data: { asset_id: assetId, batch_id: old, amount: 9990, days: LIFE_DAYS - 0.5 } });
        const a = await mkBatch(houseA);
        const b = await mkBatch(houseA); // moved in after a: today's brooder day is b's
        await Promise.all([closeBatch(a), closeBatch(b)]);
        const total = await prisma.assetDepreciation.aggregate({ where: { asset_id: assetId }, _sum: { amount: true } });
        expect(total._sum.amount?.toNumber()).toBeLessThanOrEqual(10000);
    });

    test("a retried close doesn't double-charge", async () => {
        const house = await mkHouse();
        const { assetId } = await mkAsset({ houseId: house });
        const batch = await mkBatch(house);
        await closeBatch(batch);
        await expect(closeBatch(batch)).rejects.toMatchObject({ status: 409 });
        expect(await prisma.assetDepreciation.count({ where: { asset_id: assetId, batch_id: batch } })).toBe(1);
    });
});

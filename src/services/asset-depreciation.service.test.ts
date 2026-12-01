import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import prisma from "@lib/db";
import { BatchService } from "./batch.service";
import { StockUnitService } from "./stock-unit.service";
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
    if (opts.houseId) await StockUnitService.relocate(unit!.id, opts.houseId, crypto.randomUUID());
    const asset = await prisma.asset.create({
        data: {
            stock_unit_id: unit!.id,
            name: "Brooder Heater",
            purchase_cost: 10000,
            purchase_date: opts.purchase_date ?? new Date(Date.now() - 86400_000),
            useful_life_batches: 20,
            farm_wide: opts.farm_wide ?? false,
            status: opts.status ?? "ACTIVE",
        },
    });
    assetIds.push(asset.id);
    return { assetId: asset.id, unitId: unit!.id };
}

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

/** Batches running when `end` came: started by then and not ended before it (the closing batch included). */
async function runningAt(end: Date) {
    return prisma.batches.count({
        where: { starting_date: { lte: end }, OR: [{ actual_end_date: null }, { actual_end_date: { gte: end } }] },
    });
}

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

    test("house equipment charges a closing batch in its house without any scan", async () => {
        const house = await mkHouse();
        const { assetId } = await mkAsset({ houseId: house });
        const batch = await mkBatch(house);
        await closeBatch(batch);
        const row = await rowFor(assetId, batch);
        expect(row?.amount.toNumber()).toBe(500); // 10000 / 20
        expect(row?.share.toNumber()).toBe(1);
    });

    test("a SOLD batch is charged at finalize, not at sale", async () => {
        const house = await mkHouse();
        const { assetId } = await mkAsset({ houseId: house });
        const batch = await mkBatch(house);
        await BatchService.close(batch, { status: "SOLD", force: true, recorded_by_id: profileId });
        expect(await rowFor(assetId, batch)).toBeNull();
        await BatchService.finalize(batch, profileId);
        expect((await rowFor(assetId, batch))?.amount.toNumber()).toBe(500);
    });

    test("a batch in another house is not charged", async () => {
        const { assetId } = await mkAsset({ houseId: await mkHouse() });
        const batch = await mkBatch(await mkHouse());
        await closeBatch(batch);
        expect(await rowFor(assetId, batch)).toBeNull();
    });

    test("equipment returned to the warehouse is charged to no batch", async () => {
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
        expect(await rowFor(assetId, batch)).toBeNull();
    });

    test("a RETIRED asset is not charged", async () => {
        const house = await mkHouse();
        const { assetId } = await mkAsset({ houseId: house, status: "RETIRED" });
        const batch = await mkBatch(house);
        await closeBatch(batch);
        expect(await rowFor(assetId, batch)).toBeNull();
    });

    test("a paid-off asset charges nothing", async () => {
        const house = await mkHouse();
        const { assetId } = await mkAsset({ houseId: house });
        const old = await mkBatch(await mkHouse());
        await closeBatch(old);
        await prisma.assetDepreciation.create({
            data: { asset_id: assetId, batch_id: old, amount: 10000, share: 20 },
        });
        const batch = await mkBatch(house);
        await closeBatch(batch);
        expect(await rowFor(assetId, batch)).toBeNull();
    });

    test("farm-wide splits across the batches running when this one ends", async () => {
        const { assetId } = await mkAsset({ houseId: null, farm_wide: true });
        const a = await mkBatch(await mkHouse());
        const b = await mkBatch(await mkHouse());

        await closeBatch(a);
        const aEnd = (await prisma.batches.findUniqueOrThrow({ where: { id: a } })).actual_end_date!;
        const nA = await runningAt(aEnd);
        const rowA = await rowFor(assetId, a);
        expect(rowA?.share.toNumber()).toBeCloseTo(1 / nA, 4);
        expect(rowA?.amount.toNumber()).toBeCloseTo(500 / nA, 1);

        await closeBatch(b);
        const bEnd = (await prisma.batches.findUniqueOrThrow({ where: { id: b } })).actual_end_date!;
        const nB = await runningAt(bEnd);
        expect(nB).toBe(nA - 1); // a ended before b did
        expect((await rowFor(assetId, b))?.share.toNumber()).toBeCloseTo(1 / nB, 4);
    });

    test("a retried close doesn't double-charge", async () => {
        const house = await mkHouse();
        const { assetId } = await mkAsset({ houseId: house });
        const batch = await mkBatch(house);
        await closeBatch(batch);
        await expect(closeBatch(batch)).rejects.toMatchObject({ status: 409 });
        expect(await prisma.assetDepreciation.count({ where: { asset_id: assetId } })).toBe(1);
    });

    test("a SOLD batch is charged by where the equipment was when it sold, not when its books close", async () => {
        const house = await mkHouse();
        const { assetId, unitId } = await mkAsset({ houseId: house });
        const batch = await mkBatch(house);
        await BatchService.close(batch, { status: "SOLD", force: true, recorded_by_id: profileId });
        // Moved out during the settlement window, before the books close.
        await StockUnitService.relocate(unitId, null, crypto.randomUUID());
        await BatchService.finalize(batch, profileId);
        expect((await rowFor(assetId, batch))?.amount.toNumber()).toBe(500);
    });

    test("equipment moved in after the sale isn't charged to the sold batch", async () => {
        const house = await mkHouse();
        const { assetId, unitId } = await mkAsset({ houseId: await mkHouse() });
        const batch = await mkBatch(house);
        await BatchService.close(batch, { status: "SOLD", force: true, recorded_by_id: profileId });
        await StockUnitService.relocate(unitId, house, crypto.randomUUID());
        await BatchService.finalize(batch, profileId);
        expect(await rowFor(assetId, batch)).toBeNull();
    });

    test("an asset whose QR unit is already disposed charges nothing", async () => {
        const house = await mkHouse();
        const { assetId, unitId } = await mkAsset({ houseId: house });
        await prisma.stockUnit.update({ where: { id: unitId }, data: { status: "DISPOSED" } }); // a pre-release disposal
        const batch = await mkBatch(house);
        await closeBatch(batch);
        expect(await rowFor(assetId, batch)).toBeNull();
    });

    test("two batches closing at once never charge more than the cost", async () => {
        const houseA = await mkHouse();
        const houseB = await mkHouse();
        const { assetId, unitId } = await mkAsset({ houseId: houseA });
        const old = await mkBatch(await mkHouse());
        await closeBatch(old);
        await prisma.assetDepreciation.create({ data: { asset_id: assetId, batch_id: old, amount: 9500, share: 19 } });
        const a = await mkBatch(houseA);
        // b used house A too (it passed through), so both batches owe the asset its last share.
        const b = await mkBatch(houseB);
        await prisma.batchHouseAllocation.create({
            data: { batch_id: b, to_house_id: houseA, quantity: 1, reason: "ADJUSTMENT", recorded_by_id: profileId, idempotency_key: crypto.randomUUID() },
        });
        void unitId;
        await Promise.all([closeBatch(a), closeBatch(b)]);
        const total = await prisma.assetDepreciation.aggregate({ where: { asset_id: assetId }, _sum: { amount: true } });
        expect(total._sum.amount?.toNumber()).toBe(10000);
    });
});

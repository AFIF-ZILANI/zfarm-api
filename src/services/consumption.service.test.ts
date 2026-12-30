import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import prisma from "@lib/db";
import { ConsumptionService } from "./consumption.service";
import { StockUnitService } from "./stock-unit.service";
import { ItemService } from "./item.service";
import { farmDayEnd, farmDayStart } from "@lib/farm-day";
import { houseNumber, sharedWarehouseId, provisionPrinted } from "@lib/test-fixtures";

let houseId: string;
let feedItemId: string;
let medicineItemId: string;
let profileId: string;
let purchaseId: string;
let purchaseItemId: string;
const createdConsumptionIds: string[] = [];
const createdStockUnitIds: string[] = [];
const createdItemIds: string[] = [];
const createdItemUnitIds: string[] = [];
const createdPurchaseItemIds: string[] = [];
const createdPurchaseIds: string[] = [];

describe("ConsumptionService", () => {
    beforeAll(async () => {
        const house = await prisma.houses.create({
            data: { name: "Consumption House", type: "GROWER", number: houseNumber() },
        });
        houseId = house.id;

        const profile = await prisma.profiles.create({
            data: {
                name: "Consumption Recorder",
                mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                role: "ADMIN",
            },
        });
        profileId = profile.id;

        const feedItem = await prisma.item.create({
            data: {
                name: `Feed ${crypto.randomUUID()}`,
                normalized_key: `feed ${crypto.randomUUID()}`,
                category: "FEED",
                unit: "BAG",
            },
        });
        feedItemId = feedItem.id;

        const medicineItem = await prisma.item.create({
            data: {
                name: `Antibiotic ${crypto.randomUUID()}`,
                normalized_key: `antibiotic ${crypto.randomUUID()}`,
                category: "MEDICINE",
                unit: "BOTTLE",
                is_unit_tracked: true,
            },
        });
        medicineItemId = medicineItem.id;

        const purchase = await prisma.purchase.create({
            data: {
                warehouse_id: await sharedWarehouseId(),
                purchase_date: new Date(),
                total_amount: 50,
                paid_amount: 50,
                due_amount: 0,
                recorded_by_id: profile.id,
            },
        });
        purchaseId = purchase.id;
        const purchaseItem = await prisma.purchaseItem.create({
            data: {
                purchase_id: purchase.id,
                item_id: medicineItem.id,
                quantity: 1000,
                unit: "BOTTLE",
                base_quantity: 1000,
                unit_price: 50,
                total_price: 50000,
            },
        });
        purchaseItemId = purchaseItem.id;
    });

    afterAll(async () => {
        await prisma.consumption.deleteMany({ where: { id: { in: createdConsumptionIds } } });
        // coded draws now post StockLedger OUT entries too (Critical #2 fix) --
        // clear medicineItemId's + every conversion-test item's ledger rows as well,
        // or the item deletes below trip StockLedger_item_id_fkey.
        await prisma.stockLedger.deleteMany({
            where: { item_id: { in: [feedItemId, medicineItemId, ...createdItemIds] } },
        });
        await prisma.stockHouseAllocation.deleteMany({
            where: { stock_unit_id: { in: createdStockUnitIds } },
        });
        await prisma.stockUnit.deleteMany({ where: { id: { in: createdStockUnitIds } } });
        await prisma.purchaseItem.deleteMany({
            where: { id: { in: [purchaseItemId, ...createdPurchaseItemIds] } },
        });
        await prisma.purchase.deleteMany({
            where: { id: { in: [purchaseId, ...createdPurchaseIds] } },
        });
        await prisma.itemUnit.deleteMany({ where: { id: { in: createdItemUnitIds } } });
        await prisma.item.deleteMany({
            where: { id: { in: [feedItemId, medicineItemId, ...createdItemIds] } },
        });
        await prisma.houses.delete({ where: { id: houseId } });
        await prisma.profiles.delete({ where: { id: profileId } });
    });

    test("aggregate draw (no stock_unit_id) writes a StockLedger OUT entry", async () => {
        // Simulate a prior transfer having landed 25 BAG at this house.
        await prisma.stockLedger.create({
            data: {
                item_id: feedItemId,
                quantity: 25,
                direction: "IN",
                reason: "TRANSFER",
                ref_type: "TRANSFER",
                ref_id: crypto.randomUUID(),
                idempotency_key: crypto.randomUUID(),
                location_type: "HOUSE",
                location_id: houseId,
            },
        });

        const consumption = await ConsumptionService.create({
            house_id: houseId,
            item_id: feedItemId,
            quantity: 25,
            unit: "BAG",
            date: new Date(),
            recorded_by_id: profileId,
        });
        createdConsumptionIds.push(consumption!.id);

        const ledgerEntry = await prisma.stockLedger.findFirst({
            where: { ref_type: "CONSUMPTION", ref_id: consumption!.id },
        });
        expect(ledgerEntry?.direction).toBe("OUT");
        expect(ledgerEntry?.quantity.toNumber()).toBe(25);
    });

    test("coded draw flips the unit BOUND -> IN_USE and posts a StockLedger OUT", async () => {
        const [unit] = await provisionPrinted(1);
        createdStockUnitIds.push(unit!.id);
        await StockUnitService.bind(unit!.id, { purchase_item_id: purchaseItemId });
        await StockUnitService.relocate(unit!.id, houseId, crypto.randomUUID());

        const consumption = await ConsumptionService.create({
            house_id: houseId,
            item_id: medicineItemId,
            stock_unit_id: unit!.id,
            quantity: 30,
            unit: "BOTTLE",
            date: new Date(),
            recorded_by_id: profileId,
        });
        createdConsumptionIds.push(consumption!.id);

        const updatedUnit = await prisma.stockUnit.findUniqueOrThrow({ where: { id: unit!.id } });
        expect(updatedUnit.status).toBe("IN_USE");

        // coded draws now also post a StockLedger OUT entry, symmetric with
        // purchase's unconditional StockLedger IN -- keeps balance/low-stock
        // checks accurate for medicine/vaccine/equipment too.
        const ledgerEntry = await prisma.stockLedger.findFirst({
            where: { ref_type: "CONSUMPTION", ref_id: consumption!.id },
        });
        expect(ledgerEntry?.direction).toBe("OUT");
        expect(ledgerEntry?.quantity.toNumber()).toBe(30);
        // Tagged to the house the unit was moved into, so that house's stock goes down.
        expect(ledgerEntry?.location_type).toBe("HOUSE");
    });

    test("a coded draw can't take more than is left in its unit or its lot", async () => {
        const lot = await prisma.purchaseItem.create({
            data: {
                purchase_id: purchaseId,
                item_id: medicineItemId,
                quantity: 2,
                unit: "BOTTLE",
                base_quantity: 2,
                unit_price: 50,
                total_price: 100,
                unit_count: 2,
            },
        });
        const units = await provisionPrinted(2);
        createdStockUnitIds.push(...units.map((u) => u.id));
        for (const u of units) {
            await StockUnitService.bind(u.id, { purchase_item_id: lot.id });
            await StockUnitService.relocate(u.id, houseId, crypto.randomUUID());
        }
        const draw = (unitId: string, quantity: number) =>
            ConsumptionService.create({
                house_id: houseId,
                item_id: medicineItemId,
                stock_unit_id: unitId,
                quantity,
                unit: "BOTTLE",
                date: new Date(),
                recorded_by_id: profileId,
            });

        // each unit is 1 bottle (2 / unit_count 2)
        createdConsumptionIds.push((await draw(units[0]!.id, 0.6))!.id);
        await expect(draw(units[0]!.id, 0.5)).rejects.toMatchObject({ status: 409 });
        createdConsumptionIds.push((await draw(units[0]!.id, 0.4))!.id);
        expect(
            (await prisma.stockUnit.findUniqueOrThrow({ where: { id: units[0]!.id } })).status,
        ).toBe("IN_USE");
        await expect(draw(units[1]!.id, 1.5)).rejects.toMatchObject({ status: 409 });
    }, 20_000);

    test("a coded draw naming another item's unit is refused, and nothing is written", async () => {
        const [unit] = await provisionPrinted(1);
        createdStockUnitIds.push(unit!.id);
        await StockUnitService.bind(unit!.id, { purchase_item_id: purchaseItemId }); // a medicine unit
        await StockUnitService.relocate(unit!.id, houseId, crypto.randomUUID());
        // Enough feed at the house that the ledger draw itself would succeed.
        await prisma.stockLedger.create({
            data: {
                item_id: feedItemId,
                quantity: 100,
                direction: "IN",
                reason: "PURCHASE",
                ref_type: "PURCHASE",
                ref_id: crypto.randomUUID(),
                idempotency_key: crypto.randomUUID(),
                location_type: "HOUSE",
                location_id: houseId,
            },
        });

        await expect(
            ConsumptionService.create({
                house_id: houseId,
                item_id: feedItemId, // ...but the draw is for feed
                stock_unit_id: unit!.id,
                quantity: 1,
                unit: "BAG",
                date: new Date(),
                recorded_by_id: profileId,
            }),
        ).rejects.toMatchObject({ status: 400 });

        const after = await prisma.stockUnit.findUniqueOrThrow({ where: { id: unit!.id } });
        expect(after.status).toBe("BOUND"); // not flipped to IN_USE for the wrong item
    });

    test("an item's tracking mode is fixed once it has been purchased", async () => {
        // medicineItemId has a purchase line from beforeAll.
        await expect(
            ItemService.update(medicineItemId, { is_unit_tracked: false }),
        ).rejects.toMatchObject({ status: 409 });
        // Restating the current value is not a change.
        await ItemService.update(medicineItemId, { is_unit_tracked: true });
    });

    test("a coded unit can only be used in the house it is in", async () => {
        const [unit] = await provisionPrinted(1);
        createdStockUnitIds.push(unit!.id);
        await StockUnitService.bind(unit!.id, { purchase_item_id: purchaseItemId });
        const draw = () =>
            ConsumptionService.create({
                house_id: houseId,
                item_id: medicineItemId,
                stock_unit_id: unit!.id,
                quantity: 1,
                unit: "BOTTLE",
                date: new Date(),
                recorded_by_id: profileId,
            });

        // never moved: it is still in the warehouse
        await expect(draw()).rejects.toMatchObject({
            status: 409,
            message: expect.stringContaining("warehouse"),
        });

        // moved into another house: still not here
        const other = await prisma.houses.create({
            data: { name: "Other", type: "BROODER", number: houseNumber() },
        });
        try {
            await StockUnitService.relocate(unit!.id, other.id, crypto.randomUUID());
            await expect(draw()).rejects.toMatchObject({
                status: 409,
                message: expect.stringContaining("Other"),
            });

            // moved here: now it can be used, and nothing was written by the refused draws
            await StockUnitService.relocate(unit!.id, houseId, crypto.randomUUID());
            const consumption = await draw();
            createdConsumptionIds.push(consumption!.id);
            expect(await prisma.consumption.count({ where: { stock_unit_id: unit!.id } })).toBe(1);
        } finally {
            await prisma.consumption.deleteMany({ where: { stock_unit_id: unit!.id } });
            await prisma.stockHouseAllocation.deleteMany({ where: { stock_unit_id: unit!.id } });
            await prisma.houses.delete({ where: { id: other.id } });
        }
    }, 20_000);

    test("drawing from a DISPOSED unit throws a conflict", async () => {
        const [unit] = await provisionPrinted(1);
        createdStockUnitIds.push(unit!.id);
        await StockUnitService.dispose(unit!.id);

        await expect(
            ConsumptionService.create({
                house_id: houseId,
                item_id: medicineItemId,
                stock_unit_id: unit!.id,
                quantity: 1,
                unit: "BOTTLE",
                date: new Date(),
                recorded_by_id: profileId,
            }),
        ).rejects.toMatchObject({ status: 409 });
    });

    test("getAll includes batch/house/item/stock_unit and filters by date range", async () => {
        // Simulate a prior transfer having landed 5 BAG at this house.
        await prisma.stockLedger.create({
            data: {
                item_id: feedItemId,
                quantity: 5,
                direction: "IN",
                reason: "TRANSFER",
                ref_type: "TRANSFER",
                ref_id: crypto.randomUUID(),
                idempotency_key: crypto.randomUUID(),
                location_type: "HOUSE",
                location_id: houseId,
            },
        });

        const consumption = await ConsumptionService.create({
            house_id: houseId,
            item_id: feedItemId,
            quantity: 5,
            unit: "BAG",
            date: new Date("2026-01-15T00:00:00Z"),
            recorded_by_id: profileId,
        });
        createdConsumptionIds.push(consumption!.id);

        // Scoped to this house: the shared dev database holds far more than one page of consumption.
        const { consumptions } = await ConsumptionService.getAll({
            page: 1,
            limit: 100,
            house_id: houseId,
        });
        const found = consumptions.find((c) => c.id === consumption!.id);
        expect(found).toBeDefined();
        expect(found!.item.name).toBe(
            (await prisma.item.findUniqueOrThrow({ where: { id: feedItemId } })).name,
        );
        expect(found!.house.id).toBe(houseId);

        const { consumptions: inRange } = await ConsumptionService.getAll({
            page: 1,
            limit: 100,
            house_id: houseId,
            occurred_from: new Date("2026-01-01T00:00:00Z"),
            occurred_to: new Date("2026-01-31T00:00:00Z"),
        });
        expect(inRange.some((c) => c.id === consumption!.id)).toBe(true);

        const { consumptions: outOfRange } = await ConsumptionService.getAll({
            page: 1,
            limit: 100,
            house_id: houseId,
            occurred_from: new Date("2026-02-01T00:00:00Z"),
        });
        expect(outOfRange.some((c) => c.id === consumption!.id)).toBe(false);
    });

    test("aggregate draw entered in a non-base unit converts before hitting StockLedger", async () => {
        const kgItem = await prisma.item.create({
            data: {
                name: `Consumption Conversion Item ${crypto.randomUUID()}`,
                normalized_key: `consumption conversion item ${crypto.randomUUID()}`,
                category: "FEED",
                unit: "KG",
            },
        });
        createdItemIds.push(kgItem.id);
        const itemUnit = await prisma.itemUnit.create({
            data: { item_id: kgItem.id, unit: "BAG", factor_to_base: 50, is_usable: true },
        });
        createdItemUnitIds.push(itemUnit.id);

        // Simulate a prior transfer having landed 100 KG (2 BAG) at this house.
        await prisma.stockLedger.create({
            data: {
                item_id: kgItem.id,
                quantity: 100,
                direction: "IN",
                reason: "TRANSFER",
                ref_type: "TRANSFER",
                ref_id: crypto.randomUUID(),
                idempotency_key: crypto.randomUUID(),
                location_type: "HOUSE",
                location_id: houseId,
            },
        });

        const consumption = await ConsumptionService.create({
            house_id: houseId,
            item_id: kgItem.id,
            quantity: 2,
            unit: "BAG",
            date: new Date(),
            recorded_by_id: profileId,
        });
        createdConsumptionIds.push(consumption!.id);

        expect(consumption!.quantity.toNumber()).toBe(2);
        expect(consumption!.unit).toBe("BAG");
        expect(consumption!.base_quantity.toNumber()).toBe(100);

        const ledgerEntry = await prisma.stockLedger.findFirst({
            where: { ref_type: "CONSUMPTION", ref_id: consumption!.id },
        });
        expect(ledgerEntry?.quantity.toNumber()).toBe(100);
    });

    test("coded draw entered in a non-base unit converts before posting the StockLedger OUT", async () => {
        const mlItem = await prisma.item.create({
            data: {
                name: `Consumption Coded Conversion Item ${crypto.randomUUID()}`,
                normalized_key: `consumption coded conversion item ${crypto.randomUUID()}`,
                category: "MEDICINE",
                unit: "ML",
                is_unit_tracked: true,
            },
        });
        createdItemIds.push(mlItem.id);
        const itemUnit = await prisma.itemUnit.create({
            data: { item_id: mlItem.id, unit: "LITER", factor_to_base: 1000, is_usable: true },
        });
        createdItemUnitIds.push(itemUnit.id);
        const mlPurchase = await prisma.purchase.create({
            data: {
                warehouse_id: await sharedWarehouseId(),
                purchase_date: new Date(),
                total_amount: 0,
                paid_amount: 0,
                due_amount: 0,
                recorded_by_id: profileId,
            },
        });
        createdPurchaseIds.push(mlPurchase.id);
        const mlPurchaseItem = await prisma.purchaseItem.create({
            data: {
                purchase_id: mlPurchase.id,
                item_id: mlItem.id,
                quantity: 1,
                unit: "LITER",
                base_quantity: 1000,
                unit_price: 300,
                total_price: 300,
            },
        });
        createdPurchaseItemIds.push(mlPurchaseItem.id);

        const [unit] = await provisionPrinted(1);
        createdStockUnitIds.push(unit!.id);
        await StockUnitService.bind(unit!.id, {
            purchase_item_id: mlPurchaseItem.id,
        });
        await StockUnitService.relocate(unit!.id, houseId, crypto.randomUUID());

        const consumption = await ConsumptionService.create({
            house_id: houseId,
            item_id: mlItem.id,
            stock_unit_id: unit!.id,
            quantity: 0.5,
            unit: "LITER",
            date: new Date(),
            recorded_by_id: profileId,
        });
        createdConsumptionIds.push(consumption!.id);

        // 0.5 L -> 500 mL (base) is what lands on the ledger; the unit itself no longer tracks qty.
        const ledgerEntry = await prisma.stockLedger.findFirst({
            where: { ref_type: "CONSUMPTION", ref_id: consumption!.id },
        });
        expect(ledgerEntry?.quantity.toNumber()).toBe(500);

        const updatedUnit = await prisma.stockUnit.findUniqueOrThrow({ where: { id: unit!.id } });
        expect(updatedUnit.status).toBe("IN_USE");
    });
});

describe("ConsumptionService aggregate house-balance validation", () => {
    const createdItemIds: string[] = [];
    const createdHouseIds: string[] = [];
    const createdConsumptionIds: string[] = [];
    let profileId: string;

    beforeAll(async () => {
        const profile = await prisma.profiles.create({
            data: {
                name: "House Balance Tester",
                mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                role: "ADMIN",
            },
        });
        profileId = profile.id;
    });

    afterAll(async () => {
        await prisma.consumption.deleteMany({ where: { id: { in: createdConsumptionIds } } });
        await prisma.stockLedger.deleteMany({ where: { item_id: { in: createdItemIds } } });
        await prisma.item.deleteMany({ where: { id: { in: createdItemIds } } });
        await prisma.houses.deleteMany({ where: { id: { in: createdHouseIds } } });
        await prisma.profiles.delete({ where: { id: profileId } });
    });

    test("rejects an aggregate draw that exceeds the item's balance at that house", async () => {
        const item = await prisma.item.create({
            data: {
                name: `House Balance Item ${crypto.randomUUID()}`,
                normalized_key: `house balance item ${crypto.randomUUID()}`,
                category: "FEED",
                unit: "G",
            },
        });
        createdItemIds.push(item.id);
        const house = await prisma.houses.create({
            data: {
                name: "House Balance Test House",
                type: "GROWER",
                number: Math.floor(Math.random() * 100000),
            },
        });
        createdHouseIds.push(house.id);

        await expect(
            ConsumptionService.create({
                house_id: house.id,
                item_id: item.id,
                quantity: 10,
                unit: "G",
                date: new Date(),
                recorded_by_id: profileId,
            }),
        ).rejects.toMatchObject({ status: 409 });
    });

    test("allows an aggregate draw within the item's balance at that house, and tags the OUT entry HOUSE", async () => {
        const item = await prisma.item.create({
            data: {
                name: `House Balance Item Ok ${crypto.randomUUID()}`,
                normalized_key: `house balance item ok ${crypto.randomUUID()}`,
                category: "FEED",
                unit: "G",
            },
        });
        createdItemIds.push(item.id);
        const house = await prisma.houses.create({
            data: {
                name: "House Balance Ok Test House",
                type: "GROWER",
                number: Math.floor(Math.random() * 100000),
            },
        });
        createdHouseIds.push(house.id);

        // Simulate a prior transfer having landed 50 G at this house.
        await prisma.stockLedger.create({
            data: {
                item_id: item.id,
                quantity: 50,
                direction: "IN",
                reason: "TRANSFER",
                ref_type: "TRANSFER",
                ref_id: crypto.randomUUID(),
                idempotency_key: crypto.randomUUID(),
                location_type: "HOUSE",
                location_id: house.id,
            },
        });

        const consumption = await ConsumptionService.create({
            house_id: house.id,
            item_id: item.id,
            quantity: 20,
            unit: "G",
            date: new Date(),
            recorded_by_id: profileId,
        });
        createdConsumptionIds.push(consumption!.id);

        const ledgerEntry = await prisma.stockLedger.findFirst({
            where: { ref_type: "CONSUMPTION", ref_id: consumption!.id },
        });
        expect(ledgerEntry?.location_type).toBe("HOUSE");
        expect(ledgerEntry?.location_id).toBe(house.id);
    });

    test("house stock: too much names the unit, tomorrow is refused, later today is fine, same-time draws list newest first", async () => {
        const house = await prisma.houses.create({
            data: { name: "Day Rules House", type: "GROWER", number: houseNumber() },
        });
        await prisma.stockLedger.create({
            data: {
                item_id: feedItemId,
                quantity: 10,
                direction: "IN",
                reason: "TRANSFER",
                ref_type: "TRANSFER",
                ref_id: crypto.randomUUID(),
                idempotency_key: crypto.randomUUID(),
                location_type: "HOUSE",
                location_id: house.id,
            },
        });
        const draw = (quantity: number, date: Date) =>
            ConsumptionService.create({
                house_id: house.id,
                item_id: feedItemId,
                quantity,
                unit: "BAG",
                date,
                recorded_by_id: profileId,
            });

        await expect(draw(11, new Date())).rejects.toThrow("Only 10 bag of this item");
        const tomorrow = new Date(farmDayEnd(new Date()).getTime() + 86_400_000);
        await expect(draw(1, tomorrow)).rejects.toThrow("future");

        // A day picked without a time is sent as noon, which can still be ahead of the clock.
        const laterToday = new Date(farmDayStart(new Date()).getTime() + 86_400_000 - 1);
        const ids: string[] = [];
        for (const q of [1, 2, 3]) ids.push((await draw(q, laterToday))!.id);
        createdConsumptionIds.push(...ids);
        const { consumptions } = await ConsumptionService.getAll({ house_id: house.id, page: 1, limit: 10 });
        expect(consumptions.map((c) => c.id)).toEqual(ids.reverse());
    });
});

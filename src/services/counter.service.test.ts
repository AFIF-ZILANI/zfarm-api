import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import prisma from "@lib/db";
import { sharedWarehouseId, seedStock } from "@lib/test-fixtures";
import { cleanCustomers, makeSale } from "@lib/customer-test-fixtures";
import { CounterService } from "./counter.service";

describe("CounterService reads for the counter", () => {
    let wh: string;
    let actor: string;
    let purchaseId: string;
    let qr: { id: string; name: string };
    let feed: { id: string; name: string };
    let neverBought: { id: string; name: string };
    let farmMade: string;
    let boundUnit: string;
    let unlinkedUnit: string;
    const itemIds: string[] = [];
    const saleIds: string[] = [];

    const newItem = async (name: string, over: Record<string, unknown> = {}) => {
        const item = await prisma.item.create({
            data: {
                name: `${name} ${crypto.randomUUID()}`,
                normalized_key: `${name.toLowerCase()} ${crypto.randomUUID()}`,
                category: "OTHER",
                unit: "KG",
                ...over,
            },
        });
        itemIds.push(item.id);
        return item;
    };

    beforeAll(async () => {
        wh = await sharedWarehouseId();
        actor = (
            await prisma.profiles.create({
                data: {
                    name: "Counter Reader",
                    mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                    role: "ADMIN",
                },
            })
        ).id;
        purchaseId = (
            await prisma.purchase.create({
                data: {
                    warehouse_id: wh,
                    purchase_date: new Date("2026-11-01"),
                    total_amount: 1000,
                    paid_amount: 0,
                    due_amount: 1000,
                    recorded_by_id: actor,
                },
            })
        ).id;
        // A QR item: one lot of 3 bottles costing 300 in all.
        qr = await newItem("Counter QR", {
            category: "MEDICINE",
            unit: "LITER",
            is_unit_tracked: true,
        });
        const lot = await prisma.purchaseItem.create({
            data: {
                purchase_id: purchaseId,
                item_id: qr.id,
                quantity: 300,
                unit: "LITER",
                base_quantity: 300,
                unit_count: 3,
                unit_price: 1,
                total_price: 300,
            },
        });
        boundUnit = crypto.randomUUID();
        await prisma.stockUnit.create({
            data: { id: boundUnit, purchase_item_id: lot.id, status: "BOUND" },
        });
        unlinkedUnit = crypto.randomUUID();
        await prisma.stockUnit.create({ data: { id: unlinkedUnit, status: "UNASSIGNED" } });
        // Bought stock: 500 KG, bought as 10 bags of 50 for 10000 -> 20 per KG.
        feed = await newItem("Counter Feed", { category: "FEED" });
        await prisma.itemUnit.create({
            data: { item_id: feed.id, unit: "BAG", factor_to_base: 50, is_purchasable: true },
        });
        await prisma.purchaseItem.create({
            data: {
                purchase_id: purchaseId,
                item_id: feed.id,
                quantity: 10,
                unit: "BAG",
                base_quantity: 500,
                unit_price: 1000,
                total_price: 10000,
            },
        });
        await seedStock(feed.id, wh, 500);
        // In stock but never bought (no purchase line): its cost is unknown, not zero.
        neverBought = await newItem("Counter Never Bought", { category: "FEED" });
        await seedStock(neverBought.id, wh, 10);
        // Farm-made stock is not sold from the counter.
        farmMade = (await newItem("Counter Litter", { is_farm_made: true })).id;
        await seedStock(farmMade, wh, 10);
    });

    afterAll(async () => {
        await prisma.saleItem.deleteMany({ where: { sale_id: { in: saleIds } } });
        await prisma.sale.deleteMany({ where: { id: { in: saleIds } } });
        await prisma.stockUnit.deleteMany({
            where: { OR: [{ purchase_item: { purchase_id: purchaseId } }, { id: unlinkedUnit }] },
        });
        await prisma.purchaseItem.deleteMany({ where: { purchase_id: purchaseId } });
        await prisma.purchase.delete({ where: { id: purchaseId } });
        await prisma.stockLedger.deleteMany({ where: { item_id: { in: itemIds } } });
        await prisma.item.deleteMany({ where: { id: { in: itemIds } } });
        await prisma.profiles.delete({ where: { id: actor } });
    });

    test("unit(): a sealed bottle says what it is, its size and what it cost", async () => {
        const got = await CounterService.unit(boundUnit);
        expect(got).toEqual({
            id: boundUnit,
            status: "BOUND",
            item_id: qr.id,
            item_name: qr.name,
            unit: "LITER",
            size: "100",
            cost: "100.00",
            last_price: null,
        });
    });

    test("unit(): carries the price the item last sold at", async () => {
        const sale = await prisma.sale.create({
            data: {
                kind: "CODED",
                sale_date: new Date("2026-11-20"),
                total: 80,
                paid_amount: 0,
                due_amount: 80,
                recorded_by_id: actor,
                items: {
                    create: [{ item_id: qr.id, quantity: 1, unit_price: 80, total_price: 80 }],
                },
            },
        });
        saleIds.push(sale.id);
        expect((await CounterService.unit(boundUnit)).last_price).toEqual({
            unit_price: "80.00",
            unit: null,
        });
    });

    test("unit(): an unknown code is 404 and a pack with no purchase is 409", async () => {
        await expect(CounterService.unit(crypto.randomUUID())).rejects.toMatchObject({
            status: 404,
        });
        await expect(CounterService.unit(unlinkedUnit)).rejects.toMatchObject({ status: 409 });
    });

    test("stockItems(): balance, units with the base unit first, cost per base unit", async () => {
        const rows = await CounterService.stockItems(wh);
        expect(rows.find((r) => r.item_id === feed.id)).toEqual({
            item_id: feed.id,
            name: feed.name,
            base_unit: "KG",
            available: "500",
            units: [
                { unit: "KG", factor_to_base: "1" },
                { unit: "BAG", factor_to_base: "50" },
            ],
            cost_per_base: "20",
            last_price: null,
        });
    });

    test("stockItems(): an item never bought has no cost; QR, farm-made and empty items are left out", async () => {
        const rows = await CounterService.stockItems(wh);
        expect(rows.find((r) => r.item_id === neverBought.id)?.cost_per_base).toBeNull();
        const ids = rows.map((r) => r.item_id);
        expect(ids).not.toContain(qr.id);
        expect(ids).not.toContain(farmMade);
    });
});

describe("CounterService customers and accounts", () => {
    let actor: string;
    let alpha: string;
    let beta: string;
    let inactive: string;
    let activeAccount: string;
    let inactiveAccount: string;
    const mobiles = { alpha: "", beta: "" };
    const customers: string[] = [];
    const accounts: string[] = [];
    const tag = crypto.randomUUID().slice(0, 8);

    const makeCustomerRow = async (name: string, mobile: string, is_active = true) => {
        const profile = await prisma.profiles.create({ data: { name, mobile, role: "CUSTOMER" } });
        const row = await prisma.customers.create({ data: { profile_id: profile.id, is_active } });
        customers.push(row.id);
        return row.id;
    };
    const rand = () => `+880${Math.floor(1e9 + Math.random() * 8e9)}`;

    beforeAll(async () => {
        actor = (await prisma.profiles.create({ data: { name: "Counter Cust", mobile: rand(), role: "ADMIN" } })).id;
        mobiles.alpha = rand();
        mobiles.beta = rand();
        alpha = await makeCustomerRow(`Zed Alpha ${tag}`, mobiles.alpha);
        beta = await makeCustomerRow(`Zed Beta ${tag}`, mobiles.beta);
        inactive = await makeCustomerRow(`Zed Gone ${tag}`, rand(), false);
        await makeSale(alpha, actor, 500, new Date("2026-11-20"));
        activeAccount = (await prisma.paymentInstrument.create({ data: { type: "CASH", label: `Till ${tag}` } })).id;
        inactiveAccount = (
            await prisma.paymentInstrument.create({ data: { type: "CASH", label: `Old ${tag}`, is_active: false } })
        ).id;
        accounts.push(activeAccount, inactiveAccount);
    });

    afterAll(async () => {
        await cleanCustomers({ customers, accounts, profiles: [actor] });
    });

    test("customers(): search by part of a name, any case, or part of a mobile", async () => {
        expect((await CounterService.customers(`alpha ${tag}`)).map((c) => c.id)).toEqual([alpha]);
        expect((await CounterService.customers(mobiles.beta.slice(-8))).map((c) => c.id)).toContain(beta);
        const both = (await CounterService.customers(`zed`)).map((c) => c.id);
        expect(both).toContain(alpha);
        expect(both).toContain(beta);
    });

    test("customers(): an inactive customer is not offered", async () => {
        const ids = (await CounterService.customers(`Zed Gone ${tag}`)).map((c) => c.id);
        expect(ids).not.toContain(inactive);
    });

    test("customers(): says what each owes, and exposes only the picker's fields", async () => {
        const [row] = await CounterService.customers(`alpha ${tag}`);
        expect(row).toEqual({
            id: alpha,
            name: `Zed Alpha ${tag}`,
            mobile: mobiles.alpha,
            company: null,
            owed: "500.00",
        });
    });

    test("createCustomer(): returns the picker row owing nothing; a repeated mobile is refused", async () => {
        const mobile = rand();
        const made = await CounterService.createCustomer({ name: `Zed New ${tag}`, mobile });
        customers.push(made.id);
        expect(made).toMatchObject({ name: `Zed New ${tag}`, mobile, company: null, owed: "0.00" });
        await expect(
            CounterService.createCustomer({ name: "Again", mobile }),
        ).rejects.toMatchObject({ status: 409 });
    });

    test("accounts(): active ones only, with exactly id, label and type", async () => {
        const rows = await CounterService.accounts();
        const mine = rows.find((r) => r.id === activeAccount);
        expect(mine).toEqual({ id: activeAccount, label: `Till ${tag}`, type: "CASH" });
        expect(Object.keys(mine!).sort()).toEqual(["id", "label", "type"]);
        expect(rows.map((r) => r.id)).not.toContain(inactiveAccount);
    });
});

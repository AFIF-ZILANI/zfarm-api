import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import prisma from "@lib/db";
import { SaleService } from "./sale.service";
import { AppError } from "@lib/app-error";
import {
    sharedInstrumentId,
    sharedWarehouseId,
    seedStock,
    purgeAuditLog,
} from "@lib/test-fixtures";
import { PaymentService } from "./payment.service";
import { cleanReturnedSales, makeReturnedSale } from "@lib/returned-sale-fixture";
import { cleanCustomers, makeCustomer } from "@lib/customer-test-fixtures";
import { getItemLocationBalance } from "@lib/stock-balance";
import { SaleScanService } from "./sale-scan.service";
import { createLookupService } from "@lib/lookup-factory";
import { createSaleSchema, listSalesQuerySchema } from "@validators/sale.validator";
import { SaleReturnService } from "./sale-return.service";
import { cancelSaleSchema, createSaleReturnSchema } from "@validators/sale-return.validator";
import type { Prisma } from "../../prisma/generated/prisma/client";

let itemId: string;
let warehouseId: string;
let profileId: string;
const createdSaleIds: string[] = [];
const createdItemIds: string[] = [];
const returnedSaleIds: string[] = [];

describe("SaleService", () => {
    beforeAll(async () => {
        const item = await prisma.item.create({
            data: {
                name: `Sale Item ${crypto.randomUUID()}`,
                normalized_key: `sale item ${crypto.randomUUID()}`,
                category: "OTHER",
                unit: "BAG",
            },
        });
        itemId = item.id;
        warehouseId = await sharedWarehouseId();
        await seedStock(itemId, warehouseId, 1000);
        const profile = await prisma.profiles.create({
            data: {
                name: "Sale Recorder",
                mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                role: "ADMIN",
            },
        });
        profileId = profile.id;
    });

    afterAll(async () => {
        await cleanReturnedSales(returnedSaleIds);
        await prisma.saleItem.deleteMany({ where: { sale_id: { in: createdSaleIds } } });
        await prisma.payment.deleteMany({ where: { ref_id: { in: createdSaleIds } } });
        await prisma.sale.deleteMany({ where: { id: { in: createdSaleIds } } });
        await prisma.stockLedger.deleteMany({ where: { item_id: { in: createdItemIds } } });
        await prisma.item.deleteMany({ where: { id: { in: createdItemIds } } });
        await prisma.stockLedger.deleteMany({ where: { item_id: itemId } });
        await prisma.item.delete({ where: { id: itemId } });
        await purgeAuditLog({ where: { changed_by_id: profileId } });
        await prisma.profiles.delete({ where: { id: profileId } });
    });

    test("create computes line totals and sale total with exact decimal math", async () => {
        const sale = await SaleService.create({
            kind: "STOCK",
            sale_date: new Date(),
            warehouse_id: warehouseId,
            paid_amount: 50,
            paid_to_instrument_id: await sharedInstrumentId(),
            recorded_by_id: profileId,
            items: [
                { item_id: itemId, quantity: 4, unit: "BAG", unit_price: 12.25 },
                { item_id: itemId, quantity: 2, unit: "BAG", unit_price: 8.5 },
            ],
        });
        createdSaleIds.push(sale!.id);

        // 4 * 12.25 = 49.00, 2 * 8.50 = 17.00, total = 66.00
        expect(sale!.total.toNumber()).toBeCloseTo(66.0, 2);
        // Stored as "nothing paid yet": the 50 paid at the till is a Payment into the account, so the cash
        // position sees it, and what is still owed is the stored due minus that payment.
        expect(sale!.paid_amount.toNumber()).toBe(0);
        expect(sale!.due_amount.toNumber()).toBeCloseTo(66.0, 2);
        const payments = await prisma.payment.findMany({
            where: { ref_type: "SALE", ref_id: sale!.id },
        });
        expect(payments).toHaveLength(1);
        expect(payments[0]).toMatchObject({ direction: "INCOMING", from_instrument_id: null });
        expect(payments[0]!.amount.toNumber()).toBe(50);
        expect(payments[0]!.to_instrument_id).toBeTruthy();
        expect((await PaymentService.outstandingForRef("SALE", sale!.id)).toNumber()).toBeCloseTo(
            16.0,
            2,
        );
    });

    test("createIn rolls back with the caller's transaction", async () => {
        const k1 = crypto.randomUUID();
        const line = { item_id: itemId, quantity: 1, unit: "BAG" as const, unit_price: 5 };
        const base = {
            kind: "STOCK" as const,
            sale_date: new Date(),
            warehouse_id: warehouseId,
            paid_amount: 0,
            recorded_by_id: profileId,
        };
        await expect(
            prisma.$transaction(async (tx) => {
                await SaleService.createIn(tx, { ...base, client_key: k1, items: [line] });
                // Refused: far more than the warehouse holds, so the whole transaction must undo the first sale.
                await SaleService.createIn(tx, {
                    ...base,
                    items: [{ ...line, quantity: 999_999 }],
                });
            }),
        ).rejects.toMatchObject({ status: 409 });
        expect(await prisma.sale.count({ where: { client_key: k1 } })).toBe(0);
    });

    test("paid_amount exceeding total throws bad-request", async () => {
        await expect(
            SaleService.create({
                kind: "STOCK",
                sale_date: new Date(),
                warehouse_id: warehouseId,
                paid_amount: 9999,
                recorded_by_id: profileId,
                items: [{ item_id: itemId, quantity: 1, unit: "BAG", unit_price: 5 }],
            }),
        ).rejects.toMatchObject({ status: 400 });
    });

    test("getById on unknown id throws not-found", async () => {
        await expect(
            SaleService.getById("00000000-0000-0000-0000-000000000000"),
        ).rejects.toBeInstanceOf(AppError);
    });

    test("getAll filters by date_from/date_to and item_category", async () => {
        const medicineItem = await prisma.item.create({
            data: {
                name: `Filter Medicine ${crypto.randomUUID()}`,
                normalized_key: `filter-medicine-${crypto.randomUUID()}`,
                category: "MEDICINE",
                unit: "BOTTLE",
            },
        });
        createdItemIds.push(medicineItem.id);
        await seedStock(medicineItem.id, warehouseId, 10);

        const recentSale = await SaleService.create({
            kind: "STOCK",
            sale_date: new Date(),
            warehouse_id: warehouseId,
            paid_amount: 0,
            recorded_by_id: profileId,
            items: [{ item_id: medicineItem.id, quantity: 1, unit: "BOTTLE", unit_price: 20 }],
        });
        createdSaleIds.push(recentSale!.id);

        const oldSale = await SaleService.create({
            kind: "STOCK",
            warehouse_id: warehouseId,
            sale_date: new Date(Date.now() - 10 * 86_400_000),
            paid_amount: 0,
            recorded_by_id: profileId,
            items: [{ item_id: itemId, quantity: 1, unit: "BAG", unit_price: 5 }],
        });
        createdSaleIds.push(oldSale!.id);

        const { sales: dateFiltered } = await SaleService.getAll({
            page: 1,
            limit: 100,
            date_from: new Date(Date.now() - 86_400_000),
        });
        expect(dateFiltered.some((s) => s.id === recentSale!.id)).toBe(true);
        expect(dateFiltered.some((s) => s.id === oldSale!.id)).toBe(false);

        const { sales: categoryFiltered } = await SaleService.getAll({
            page: 1,
            limit: 100,
            item_category: "MEDICINE",
        });
        expect(categoryFiltered.some((s) => s.id === recentSale!.id)).toBe(true);
        expect(categoryFiltered.some((s) => s.id === oldSale!.id)).toBe(false);
    });
    test("summary totals move by exactly the sale just created", async () => {
        const before = await SaleService.summary({});

        const sale = await SaleService.create({
            kind: "STOCK",
            sale_date: new Date(),
            warehouse_id: warehouseId,
            paid_amount: 20,
            paid_to_instrument_id: await sharedInstrumentId(),
            recorded_by_id: profileId,
            items: [{ item_id: itemId, quantity: 2, unit: "BAG", unit_price: 50 }],
        });
        createdSaleIds.push(sale!.id);

        const after = await SaleService.summary({});
        expect(after.count - before.count).toBe(1);
        expect(parseFloat(after.total_revenue) - parseFloat(before.total_revenue)).toBeCloseTo(
            100,
            2,
        );
        expect(parseFloat(after.total_due) - parseFloat(before.total_due)).toBeCloseTo(80, 2);
    });

    test("summary: returns and refunds come off revenue, dues and profit", async () => {
        const account = await sharedInstrumentId();
        const day = new Date(Date.UTC(2006, 4, 1));
        const range = { date_from: day, date_to: new Date(Date.UTC(2006, 4, 2)) };
        const before = await SaleService.summary({});
        // 900 paid in full, one bag (180) back and refunded; it cost 500, a fifth of that goes back with the bag.
        const refunded = await makeReturnedSale({
            actor: profileId,
            account,
            date: day,
            cost: 500,
        });
        // 900 owed in full, one bag back: the credit comes off what's still owed.
        const owing = await makeReturnedSale({
            actor: profileId,
            account,
            date: day,
            paid: 0,
            cost: 500,
        });
        returnedSaleIds.push(refunded, owing);

        // Filtered (a range reads sale ids into the payment sum) ...
        const s = await SaleService.summary(range);
        expect(s.count).toBe(2);
        expect(s.total_revenue).toBe("1440");
        expect(s.total_due).toBe("720");
        expect(s.cost_known).toBe("800.00");
        expect(s.gross_profit).toBe("640.00");
        // ... and unfiltered (every payment counts).
        const after = await SaleService.summary({});
        expect(parseFloat(after.total_revenue) - parseFloat(before.total_revenue)).toBeCloseTo(
            1440,
            2,
        );
        expect(parseFloat(after.total_due) - parseFloat(before.total_due)).toBeCloseTo(720, 2);
    });

    test("list and detail rows carry the true paid and due, payments made later included", async () => {
        const account = await sharedInstrumentId();
        const sale = await SaleService.create({
            kind: "STOCK",
            sale_date: new Date(),
            warehouse_id: warehouseId,
            paid_amount: 30,
            paid_to_instrument_id: account,
            recorded_by_id: profileId,
            items: [{ item_id: itemId, quantity: 1, unit: "BAG", unit_price: 100 }],
        });
        createdSaleIds.push(sale!.id);
        await PaymentService.create({
            ref_type: "SALE",
            ref_id: sale!.id,
            amount: 20,
            payment_date: new Date(),
            to_instrument_id: account,
        });

        const detail = await SaleService.getById(sale!.id);
        expect([detail.paid, detail.due]).toEqual(["50.00", "50.00"]);
        // The stored snapshot is still in the response for old clients.
        expect(detail.paid_amount.toNumber()).toBe(0);
        expect(detail.due_amount.toNumber()).toBe(100);

        const { sales } = await SaleService.getAll({ page: 1, limit: 100 });
        const row = sales.find((s) => s.id === sale!.id)!;
        expect([row.paid, row.due]).toEqual(["50.00", "50.00"]);
    });
});

describe("SaleService status filter and history", () => {
    let actor: string;
    let customer: string;
    let account: string;
    let wh: string;
    const ids: string[] = [];
    // A day no other test sells on, so the date range below holds only this block's sales.
    const day = new Date(Date.UTC(2009, 5, 1));
    const range = { date_from: day, date_to: new Date(Date.UTC(2009, 5, 2)) };

    // Five bags at 100 (500), `paid` of it paid on the day.
    const sell = async (paid: number) => {
        const item = await prisma.item.create({
            data: {
                name: `Status ${crypto.randomUUID()}`,
                normalized_key: `status ${crypto.randomUUID()}`,
                category: "OTHER",
                unit: "BAG",
            },
        });
        await seedStock(item.id, wh, 10);
        const sale = await SaleService.create({
            kind: "STOCK",
            sale_date: day,
            warehouse_id: wh,
            paid_amount: paid,
            ...(paid > 0 && { paid_to_instrument_id: account }),
            recorded_by_id: actor,
            items: [{ item_id: item.id, quantity: 5, unit: "BAG", unit_price: 100 }],
        } as never);
        ids.push(sale!.id);
        return sale!;
    };
    const idsFor = async (status: string, extra: Record<string, unknown> = {}) =>
        (
            await SaleService.getAll({ page: 1, limit: 100, ...range, status, ...extra } as never)
        ).sales
            .map((s) => s.id)
            .sort();

    beforeAll(async () => {
        wh = await sharedWarehouseId();
        account = await sharedInstrumentId();
        customer = await makeCustomer();
        actor = (
            await prisma.profiles.create({
                data: {
                    name: "Status Actor",
                    mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                    role: "ADMIN",
                },
            })
        ).id;
    });

    afterAll(async () => {
        await cleanReturnedSales(ids);
        await cleanCustomers({ customers: [customer], accounts: [], profiles: [] });
        await purgeAuditLog({ where: { changed_by_id: actor } });
        await prisma.profiles.delete({ where: { id: actor } });
    });

    test("status filter: unpaid, part paid, paid, cancelled -- and a sale returned in full is none of the money ones", async () => {
        const unpaid = await sell(0);
        const part = await sell(200);
        const paid = await sell(500);
        // 900 paid, one bag back and refunded: still fully paid.
        const refunded = await makeReturnedSale({ actor, account, date: day });
        ids.push(refunded);
        // Everything back with nothing paid: it owes nothing, but it reads "Returned", not "Paid".
        const allBack = await sell(0);
        await SaleReturnService.create(
            allBack.id,
            createSaleReturnSchema.parse({
                return_date: day,
                reason: "All of it came back",
                lines: [{ sale_item_id: allBack.items[0]!.id, quantity: 5 }],
            }),
            actor,
        );
        const cancelled = await sell(0);
        await SaleReturnService.cancel(
            cancelled.id,
            cancelSaleSchema.parse({ return_date: day, reason: "Entered twice" }),
            actor,
        );

        expect(await idsFor("UNPAID")).toEqual([unpaid.id]);
        expect(await idsFor("PART_PAID")).toEqual([part.id]);
        expect(await idsFor("PAID")).toEqual([paid.id, refunded].sort());
        expect(await idsFor("CANCELLED")).toEqual([cancelled.id]);

        // Paging counts the filtered set, not every sale in the range.
        const second = await SaleService.getAll({
            page: 2,
            limit: 1,
            ...range,
            status: "PAID",
        } as never);
        expect(second.meta.total).toBe(2);
        expect(second.sales).toHaveLength(1);
        // It combines with the other filters.
        expect(await idsFor("UNPAID", { kind: "CODED" })).toEqual([]);
        expect(await idsFor("UNPAID", { kind: "STOCK" })).toEqual([unpaid.id]);
    });

    test("the list takes only the five known statuses", () => {
        expect(listSalesQuerySchema.safeParse({ status: "WAITING_SCAN" }).success).toBe(true);
        expect(listSalesQuerySchema.safeParse({ status: "RETURNED" }).success).toBe(false);
    });

    test("detail lists the payments and the returns on the sale", async () => {
        const label = (await prisma.paymentInstrument.findUniqueOrThrow({ where: { id: account } }))
            .label;
        const id = await makeReturnedSale({ actor, account, date: day });
        ids.push(id);
        const d = await SaleService.getById(id);
        expect(d.payments.map((p) => [p.direction, p.amount, p.account])).toEqual([
            ["INCOMING", "900.00", label],
            ["OUTGOING", "180.00", label],
        ]);
        // A refund is real money out: not flagged as an advance.
        expect(d.payments.map((p) => p.kept_as_advance)).toEqual([false, false]);
        expect(d.returns).toHaveLength(1);
        expect(d.returns[0]).toMatchObject({
            reason: "Came back",
            credit: "180.00",
            refund: "180.00",
            to_advance: "0.00",
            cancel: false,
            items: [{ sale_item_id: d.items[0]!.id, quantity: "1", credit: "180.00" }],
        });
    });

    test("a return kept as advance flags its give-back leg: cash didn't move", async () => {
        const id = await makeReturnedSale({
            actor,
            account,
            date: day,
            customer_id: customer,
            how: "ADVANCE",
        });
        ids.push(id);
        const d = await SaleService.getById(id);
        expect(d.returns[0]).toMatchObject({ refund: "0.00", to_advance: "180.00" });
        expect(d.payments.map((p) => [p.direction, p.kept_as_advance])).toEqual([
            ["INCOMING", false],
            ["OUTGOING", true],
        ]);
    });

    test("a cancel shows as the sale's last return, flagged", async () => {
        const sale = await sell(0);
        await SaleReturnService.cancel(
            sale.id,
            cancelSaleSchema.parse({ return_date: day, reason: "Wrong customer" }),
            actor,
        );
        const d = await SaleService.getById(sale.id);
        expect(d.payments).toEqual([]);
        expect(d.returns.map((r) => [r.reason, r.cancel])).toEqual([["Wrong customer", true]]);
    });
});

describe("SaleService stock", () => {
    let wh: string;
    let item: string;
    let actor: string;
    const saleIds: string[] = [];
    const sell = (quantity: number, over: Record<string, unknown> = {}) =>
        SaleService.create({
            kind: "STOCK",
            sale_date: new Date(),
            warehouse_id: wh,
            paid_amount: 0,
            recorded_by_id: actor,
            items: [{ item_id: item, quantity, unit: "BAG", unit_price: 10 }],
            ...over,
        } as never);
    const onHand = () =>
        prisma
            .$transaction((tx) => getItemLocationBalance(tx, item, "WAREHOUSE", wh))
            .then((d) => d.toNumber());

    beforeAll(async () => {
        wh = await sharedWarehouseId();
        item = (
            await prisma.item.create({
                data: {
                    name: `Stock Sale ${crypto.randomUUID()}`,
                    normalized_key: `stock sale ${crypto.randomUUID()}`,
                    category: "OTHER",
                    unit: "BAG",
                },
            })
        ).id;
        actor = (
            await prisma.profiles.create({
                data: {
                    name: "Stock Sale Actor",
                    mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                    role: "ADMIN",
                },
            })
        ).id;
        await seedStock(item, wh, 10);
    });

    afterAll(async () => {
        await prisma.saleItem.deleteMany({ where: { sale_id: { in: saleIds } } });
        await prisma.sale.deleteMany({ where: { id: { in: saleIds } } });
        await prisma.stockLedger.deleteMany({ where: { item_id: item } });
        await prisma.item.delete({ where: { id: item } });
        await purgeAuditLog({ where: { changed_by_id: actor } });
        await prisma.profiles.delete({ where: { id: actor } });
    });

    test("a sale takes its quantity out of the warehouse and links the ledger row to the sale", async () => {
        const s = await sell(4);
        saleIds.push(s!.id);
        expect(await onHand()).toBe(6);
        const out = await prisma.stockLedger.findMany({
            where: { ref_type: "SALE", ref_id: s!.id },
        });
        expect(out).toHaveLength(1);
        expect(out[0]!.direction).toBe("OUT");
    });

    test("selling more than is in stock is refused and writes nothing", async () => {
        const before = await prisma.sale.count();
        await expect(sell(7)).rejects.toMatchObject({ status: 409 });
        expect(await prisma.sale.count()).toBe(before);
        expect(await onHand()).toBe(6);
    });

    test("two lines of one item are checked together", async () => {
        await expect(
            sell(0, {
                items: [
                    { item_id: item, quantity: 4, unit: "BAG", unit_price: 10 },
                    { item_id: item, quantity: 4, unit: "BAG", unit_price: 10 },
                ],
            }),
        ).rejects.toMatchObject({ status: 409 });
        expect(await onHand()).toBe(6);
    });

    test("farm-made items are their own kind of sale: no warehouse, no stock", async () => {
        const litter = (
            await prisma.item.create({
                data: {
                    name: `Litter ${crypto.randomUUID()}`,
                    normalized_key: `litter ${crypto.randomUUID()}`,
                    category: "WASTE",
                    unit: "KG",
                    is_farm_made: true,
                },
            })
        ).id;
        try {
            const litterLine = { item_id: litter, quantity: 500, unit: "KG", unit_price: 2 };
            const s = await sell(0, {
                kind: "FARM_MADE",
                warehouse_id: undefined,
                items: [litterLine],
            });
            saleIds.push(s!.id);
            expect(s!.kind).toBe("FARM_MADE");
            expect(s!.total.toNumber()).toBe(1000);
            expect(await prisma.stockLedger.count({ where: { ref_id: s!.id } })).toBe(0);

            // Mixed with bought stock it's refused: one kind per sale.
            await expect(
                sell(0, {
                    kind: "FARM_MADE",
                    warehouse_id: undefined,
                    items: [
                        litterLine,
                        { item_id: item, quantity: 1, unit: "BAG", unit_price: 10 },
                    ],
                }),
            ).rejects.toMatchObject({ status: 400 });
            expect(await onHand()).toBe(6);
        } finally {
            await prisma.saleItem.deleteMany({ where: { item_id: litter } });
            await prisma.item.delete({ where: { id: litter } });
        }
    });

    test("bought-stock sale needs a warehouse and stores it", async () => {
        await expect(sell(1, { warehouse_id: undefined })).rejects.toMatchObject({ status: 400 });
        const s = await sell(1);
        saleIds.push(s!.id);
        expect(s!.kind).toBe("STOCK");
        expect(s!.warehouse_id).toBe(wh);
    });
});

describe("SaleService client_key", () => {
    let wh: string;
    let item: string;
    let actor: string;
    const saleIds: string[] = [];
    const sell = (quantity: number, over: Record<string, unknown> = {}) =>
        SaleService.create({
            kind: "STOCK",
            sale_date: new Date(),
            warehouse_id: wh,
            paid_amount: 0,
            recorded_by_id: actor,
            items: [{ item_id: item, quantity, unit: "BAG", unit_price: 10 }],
            ...over,
        } as never);
    const onHand = () =>
        prisma
            .$transaction((tx) => getItemLocationBalance(tx, item, "WAREHOUSE", wh))
            .then((d) => d.toNumber());

    beforeAll(async () => {
        wh = await sharedWarehouseId();
        item = (
            await prisma.item.create({
                data: {
                    name: `Key Sale ${crypto.randomUUID()}`,
                    normalized_key: `key sale ${crypto.randomUUID()}`,
                    category: "OTHER",
                    unit: "BAG",
                },
            })
        ).id;
        actor = (
            await prisma.profiles.create({
                data: {
                    name: "Key Sale Actor",
                    mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                    role: "ADMIN",
                },
            })
        ).id;
        await seedStock(item, wh, 20);
    });

    afterAll(async () => {
        await prisma.saleItem.deleteMany({ where: { sale_id: { in: saleIds } } });
        await prisma.sale.deleteMany({ where: { id: { in: saleIds } } });
        await prisma.stockLedger.deleteMany({ where: { item_id: item } });
        await prisma.item.delete({ where: { id: item } });
        await purgeAuditLog({ where: { changed_by_id: actor } });
        await prisma.profiles.delete({ where: { id: actor } });
    });

    test("same client_key twice saves one sale and deducts stock once", async () => {
        const key = crypto.randomUUID();
        const before = await onHand();
        const a = await sell(2, { client_key: key });
        saleIds.push(a!.id);
        const b = await sell(2, { client_key: key });
        expect(b!.id).toBe(a!.id);
        // A repeat comes back shaped like a fresh create.
        expect(b!.items).toHaveLength(1);
        expect(b!.items[0]!.item).toBeTruthy();
        expect(await prisma.sale.count({ where: { client_key: key } })).toBe(1);
        expect(before - (await onHand())).toBe(2);
    });

    test("two concurrent sends with one key save once", async () => {
        const key = crypto.randomUUID();
        const before = await onHand();
        const [a, b] = await Promise.all([
            sell(1, { client_key: key }),
            sell(1, { client_key: key }),
        ]);
        saleIds.push(a!.id);
        expect(a!.id).toBe(b!.id);
        expect(await prisma.sale.count({ where: { client_key: key } })).toBe(1);
        expect(before - (await onHand())).toBe(1);
    });

    test("no client_key still saves every time", async () => {
        const a = await sell(1);
        const b = await sell(1);
        saleIds.push(a!.id, b!.id);
        expect(b!.id).not.toBe(a!.id);
    });

    test("client_key must be a uuid", () => {
        const base = {
            sale_date: new Date(),
            warehouse_id: crypto.randomUUID(),
            items: [{ item_id: crypto.randomUUID(), quantity: 1, unit: "BAG", unit_price: 10 }],
        };
        expect(
            createSaleSchema.safeParse({ ...base, client_key: crypto.randomUUID() }).success,
        ).toBe(true);
        expect(createSaleSchema.safeParse({ ...base, client_key: "not-a-uuid" }).success).toBe(
            false,
        );
    });
});

describe("SaleService kinds", () => {
    let wh: string;
    let actor: string;
    let purchaseId: string;
    const items: Record<"coded" | "plain" | "farm" | "equipment", string> = {
        coded: "",
        plain: "",
        farm: "",
        equipment: "",
    };
    const saleIds: string[] = [];
    const newItem = (over: Record<string, unknown>) =>
        prisma.item
            .create({
                data: {
                    name: `Kind Item ${crypto.randomUUID()}`,
                    normalized_key: `kind item ${crypto.randomUUID()}`,
                    category: "OTHER",
                    unit: "UNIT",
                    ...over,
                },
            })
            .then((i) => i.id);
    const sell = (
        kind: string,
        lines: Record<string, unknown>[],
        over: Record<string, unknown> = {},
    ) =>
        SaleService.create({
            kind,
            sale_date: new Date(),
            paid_amount: 0,
            recorded_by_id: actor,
            items: lines,
            ...over,
        } as never).then((s) => {
            saleIds.push(s!.id);
            return s!;
        });
    const bottles = (n: number) => ({ item_id: items.coded, quantity: n, unit_price: 50 });

    beforeAll(async () => {
        wh = await sharedWarehouseId();
        actor = (
            await prisma.profiles.create({
                data: {
                    name: "Kind Sale Actor",
                    mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                    role: "ADMIN",
                },
            })
        ).id;
        items.coded = await newItem({ category: "MEDICINE", unit: "LITER", is_unit_tracked: true });
        items.plain = await newItem({ category: "FEED", unit: "KG" });
        items.farm = await newItem({ category: "WASTE", unit: "KG", is_farm_made: true });
        items.equipment = await newItem({
            category: "EQUIPMENT",
            unit: "UNIT",
            is_unit_tracked: true,
        });
        await seedStock(items.plain, wh, 100);
        purchaseId = (
            await prisma.purchase.create({
                data: {
                    warehouse_id: wh,
                    purchase_date: new Date(),
                    total_amount: 300,
                    paid_amount: 0,
                    due_amount: 300,
                    recorded_by_id: actor,
                },
            })
        ).id;
        // Three sealed bottles of the coded item, and one of the equipment item.
        for (const [item_id, count] of [
            [items.coded, 3],
            [items.equipment, 1],
        ] as const) {
            const lot = await prisma.purchaseItem.create({
                data: {
                    purchase_id: purchaseId,
                    item_id,
                    quantity: count,
                    unit: "UNIT",
                    base_quantity: count,
                    unit_count: count,
                    unit_price: 100,
                    total_price: 100 * count,
                },
            });
            await prisma.stockUnit.createMany({
                data: Array.from({ length: count }, () => ({
                    purchase_item_id: lot.id,
                    status: "BOUND" as const,
                })),
            });
        }
    });

    afterAll(async () => {
        const all = Object.values(items);
        await prisma.saleReturnItem.deleteMany({
            where: { sale_return: { sale_id: { in: saleIds } } },
        });
        await prisma.saleReturn.deleteMany({ where: { sale_id: { in: saleIds } } });
        await prisma.saleItem.deleteMany({ where: { sale_id: { in: saleIds } } });
        await prisma.sale.deleteMany({ where: { id: { in: saleIds } } });
        await prisma.stockUnit.deleteMany({
            where: { purchase_item: { purchase_id: purchaseId } },
        });
        await prisma.purchaseItem.deleteMany({ where: { purchase_id: purchaseId } });
        await prisma.purchase.delete({ where: { id: purchaseId } });
        await prisma.stockLedger.deleteMany({ where: { item_id: { in: all } } });
        await prisma.item.deleteMany({ where: { id: { in: all } } });
        await purgeAuditLog({ where: { changed_by_id: actor } });
        await prisma.profiles.delete({ where: { id: actor } });
    });

    test("each kind only takes its own items", async () => {
        const line = (item_id: string) => ({ item_id, quantity: 1, unit: "KG", unit_price: 10 });
        const cases: [string, string, Record<string, unknown>][] = [
            ["CODED", items.plain, {}],
            ["STOCK", items.coded, { warehouse_id: wh }],
            ["STOCK", items.farm, { warehouse_id: wh }],
            ["FARM_MADE", items.plain, {}],
        ];
        for (const [kind, item_id, over] of cases) {
            const name = (await prisma.item.findUniqueOrThrow({ where: { id: item_id } })).name;
            const attempt = sell(kind, [line(item_id)], over);
            await expect(attempt).rejects.toMatchObject({ status: 400 });
            await expect(attempt).rejects.toThrow(name);
        }
    });

    test("QR sale: whole bottles only, no stock leaves at save", async () => {
        await expect(sell("CODED", [bottles(1.5)])).rejects.toMatchObject({ status: 400 });
        const s = await sell("CODED", [bottles(2)]);
        expect(s.kind).toBe("CODED");
        expect(s.warehouse_id).toBeNull();
        expect(s.items[0]!.unit).toBeNull();
        expect(s.total.toNumber()).toBe(100);
        expect(await prisma.stockLedger.count({ where: { ref_type: "SALE", ref_id: s.id } })).toBe(
            0,
        );
        expect(
            await prisma.stockUnit.count({
                where: { purchase_item: { item_id: items.coded }, status: "BOUND" },
            }),
        ).toBe(3);
    });

    test("QR sale can't ask for more sealed bottles than exist", async () => {
        const attempt = sell("CODED", [bottles(4)]);
        await expect(attempt).rejects.toMatchObject({ status: 409 });
        await expect(attempt).rejects.toThrow(/3/);
    });

    test("QR sale refuses equipment", async () => {
        const attempt = sell("CODED", [{ item_id: items.equipment, quantity: 1, unit_price: 500 }]);
        await expect(attempt).rejects.toMatchObject({ status: 400 });
        await expect(attempt).rejects.toThrow("Equipment can't be sold yet");
    });

    test("farm-made sale needs no warehouse and moves no stock", async () => {
        const s = await sell("FARM_MADE", [
            { item_id: items.farm, quantity: 200, unit: "KG", unit_price: 3 },
        ]);
        expect(s.warehouse_id).toBeNull();
        expect(await prisma.stockLedger.count({ where: { ref_id: s.id } })).toBe(0);
    });

    test("list shows kind and scan progress", async () => {
        const coded = await sell("CODED", [bottles(2)]);
        const sealed = await prisma.stockUnit.findFirstOrThrow({
            where: { status: "BOUND", purchase_item: { item_id: items.coded } },
        });
        await SaleScanService.scan(coded.id, sealed.id, actor);
        const stock = await sell(
            "STOCK",
            [{ item_id: items.plain, quantity: 1, unit: "KG", unit_price: 9 }],
            {
                warehouse_id: wh,
            },
        );

        const { sales } = await SaleService.getAll({ page: 1, limit: 100 } as never);
        const row = (id: string) => sales.find((x) => x.id === id)!;
        expect(row(coded.id)).toMatchObject({ kind: "CODED", scan: { needed: 2, scanned: 1 } });
        expect(row(stock.id)).toMatchObject({ kind: "STOCK", warehouse_id: wh, scan: null });

        const onlyCoded = await SaleService.getAll({ page: 1, limit: 100, kind: "CODED" } as never);
        expect(onlyCoded.sales.every((x) => x.kind === "CODED")).toBe(true);
        expect(onlyCoded.sales.map((x) => x.id)).not.toContain(stock.id);
    });

    test("detail lists scanned bottles", async () => {
        const coded = await sell("CODED", [bottles(1)]);
        const sealed = await prisma.stockUnit.findFirstOrThrow({
            where: { status: "BOUND", purchase_item: { item_id: items.coded } },
        });
        await SaleScanService.scan(coded.id, sealed.id, actor);
        const detail = await SaleService.getById(coded.id);
        expect(detail.items[0]!.scanned).toBe(1);
        expect(detail.bottles.map((b) => b.id)).toEqual([sealed.id]);
        expect(detail.warehouse).toBeNull();
    });

    test("sellable counts sealed bottles and warehouse balances", async () => {
        const sealed = await prisma.stockUnit.count({
            where: { status: "BOUND", purchase_item: { item_id: items.coded } },
        });
        const coded = await SaleService.sellable({ kind: "CODED" });
        expect(coded.find((r) => r.item_id === items.coded)?.available).toBe(sealed);
        expect(coded.find((r) => r.item_id === items.equipment)).toBeUndefined(); // equipment can't be sold yet

        const stock = await SaleService.sellable({ kind: "STOCK", warehouse_id: wh });
        const onHand = await prisma.$transaction((tx) =>
            getItemLocationBalance(tx, items.plain, "WAREHOUSE", wh),
        );
        expect(stock.find((r) => r.item_id === items.plain)?.available).toBe(onHand.toString());
        expect(stock.find((r) => r.item_id === items.coded)).toBeUndefined();
    });

    test("a payload without kind is a bought-stock sale (clients from before kinds keep working)", async () => {
        const parsed = createSaleSchema.parse({
            sale_date: new Date().toISOString(),
            warehouse_id: wh,
            items: [{ item_id: items.plain, quantity: 1, unit: "KG", unit_price: 9 }],
        });
        expect(parsed.kind).toBe("STOCK");
    });

    test("status filter WAITING_SCAN lists QR sales that still have packs to scan", async () => {
        // Earlier tests used up most sealed bottles; add a few so every sale below can be made and scanned.
        const lot = await prisma.purchaseItem.create({
            data: {
                purchase_id: purchaseId,
                item_id: items.coded,
                quantity: 4,
                unit: "UNIT",
                base_quantity: 4,
                unit_count: 4,
                unit_price: 100,
                total_price: 400,
            },
        });
        await prisma.stockUnit.createMany({
            data: Array.from({ length: 4 }, () => ({
                purchase_item_id: lot.id,
                status: "BOUND" as const,
            })),
        });
        const scanOne = async (sale_id: string) => {
            const sealed = await prisma.stockUnit.findFirstOrThrow({
                where: { status: "BOUND", purchase_item: { item_id: items.coded } },
            });
            await SaleScanService.scan(sale_id, sealed.id, actor);
        };
        const half = await sell("CODED", [bottles(2)]);
        await scanOne(half.id);
        const none = await sell("CODED", [bottles(1)]);
        const done = await sell("CODED", [bottles(1)]);
        await scanOne(done.id);
        const gone = await sell("CODED", [bottles(1)]);
        await SaleReturnService.cancel(
            gone.id,
            cancelSaleSchema.parse({ return_date: new Date(), reason: "Changed their mind" }),
            actor,
        );
        const stock = await sell(
            "STOCK",
            [{ item_id: items.plain, quantity: 1, unit: "KG", unit_price: 9 }],
            { warehouse_id: wh },
        );

        const { sales } = await SaleService.getAll({
            page: 1,
            limit: 100,
            status: "WAITING_SCAN",
        } as never);
        const got = sales.map((s) => s.id);
        expect(got).toContain(half.id);
        expect(got).toContain(none.id);
        for (const other of [done.id, gone.id, stock.id]) expect(got).not.toContain(other);
    });

    test("a unit used on a sale line can't be deleted", async () => {
        const code = `SALE_TEST_${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        const unit = await prisma.unit.create({ data: { code, label: code } });
        const s = await prisma.sale.create({
            data: {
                kind: "FARM_MADE",
                sale_date: new Date(),
                total: 1,
                paid_amount: 0,
                due_amount: 1,
                recorded_by_id: actor,
                items: {
                    create: [
                        {
                            item_id: items.farm,
                            quantity: 1,
                            unit: code,
                            unit_price: 1,
                            total_price: 1,
                        },
                    ],
                },
            },
        });
        saleIds.push(s.id);
        try {
            await expect(
                createLookupService(prisma.unit, "Unit").remove(unit.id),
            ).rejects.toMatchObject({
                status: 409,
            });
            expect(
                (await prisma.saleItem.findFirstOrThrow({ where: { sale_id: s.id } })).unit,
            ).toBe(code);
        } finally {
            await prisma.saleItem.deleteMany({ where: { sale_id: s.id } });
            await prisma.unit.deleteMany({ where: { id: unit.id } });
        }
    });

    test("discounts work like purchases: each line's own, then one on the whole sale", async () => {
        const s = await sell(
            "STOCK",
            [
                {
                    item_id: items.plain,
                    quantity: 2,
                    unit: "KG",
                    unit_price: 100,
                    discount_type: "FLAT",
                    discount_value: 20,
                },
                {
                    item_id: items.plain,
                    quantity: 1,
                    unit: "KG",
                    unit_price: 50,
                    discount_type: "PERCENT",
                    discount_value: 10,
                },
            ],
            { warehouse_id: wh, discount_type: "PERCENT", discount_value: 10 },
        );
        expect(s.items.map((l) => l.total_price.toNumber()).sort()).toEqual([180, 45].sort());
        expect(s.total.toNumber()).toBe(202.5);
        expect(s.discount_type).toBe("PERCENT");
        expect(s.discount_value?.toNumber()).toBe(10);
        expect(s.items.find((l) => l.discount_type === "FLAT")?.discount_value?.toNumber()).toBe(
            20,
        );
    });

    test("a discount bigger than what it discounts is refused", async () => {
        const line = { item_id: items.plain, quantity: 1, unit: "KG", unit_price: 100 };
        await expect(
            sell("STOCK", [{ ...line, discount_type: "FLAT", discount_value: 101 }], {
                warehouse_id: wh,
            }),
        ).rejects.toMatchObject({ status: 400 });
        await expect(
            sell("STOCK", [line], {
                warehouse_id: wh,
                discount_type: "PERCENT",
                discount_value: 120,
            }),
        ).rejects.toMatchObject({ status: 400 });
    });

    test("the payment taken at the sale keeps its date, reference and note", async () => {
        const s = await sell(
            "FARM_MADE",
            [{ item_id: items.farm, quantity: 10, unit: "KG", unit_price: 10 }],
            {
                paid_amount: 60,
                paid_to_instrument_id: await sharedInstrumentId(),
                payment_date: new Date("2026-11-05"),
                payment_transaction_ref: "BKASH-77",
                payment_note: "Paid at the gate",
            },
        );
        const pay = await prisma.payment.findFirstOrThrow({
            where: { ref_type: "SALE", ref_id: s.id },
        });
        expect(pay.amount.toNumber()).toBe(60);
        expect(pay.payment_date.toISOString().slice(0, 10)).toBe("2026-11-05");
        expect(pay.transaction_ref).toBe("BKASH-77");
        expect(pay.note).toBe("Paid at the gate");
        await prisma.payment.deleteMany({ where: { ref_id: s.id } });
    });

    test("a QR line keeps the pack unit it was sold in, and only one of the item's units", async () => {
        const s = await sell("CODED", [
            { item_id: items.coded, quantity: 1, unit: "LITER", unit_price: 50 },
        ]);
        expect(s.items[0]!.unit).toBe("LITER");
        await expect(
            sell("CODED", [{ item_id: items.coded, quantity: 1, unit: "KG", unit_price: 50 }]),
        ).rejects.toMatchObject({ status: 400 });
    });

    test("bought stock can be sold in a unit it is bought in (a bag of feed)", async () => {
        const bag = await prisma.itemUnit.create({
            data: {
                item_id: items.plain,
                unit: "BAG",
                factor_to_base: 25,
                is_purchasable: true,
                is_usable: false,
            },
        });
        try {
            const s = await sell(
                "STOCK",
                [{ item_id: items.plain, quantity: 2, unit: "BAG", unit_price: 1500 }],
                {
                    warehouse_id: wh,
                },
            );
            const out = await prisma.stockLedger.findFirstOrThrow({
                where: { ref_type: "SALE", ref_id: s.id },
            });
            expect(out.quantity.toNumber()).toBe(50);
        } finally {
            await prisma.itemUnit.delete({ where: { id: bag.id } });
        }
    });
});

describe("SaleService cost", () => {
    let wh: string;
    let actor: string;
    let bought: string;
    let neverBought: string;
    let litter: string;
    let purchaseId: string;
    const saleIds: string[] = [];
    const item = (name: string, over: Record<string, unknown> = {}) =>
        prisma.item
            .create({
                data: {
                    name: `${name} ${crypto.randomUUID()}`,
                    normalized_key: `${name.toLowerCase()} ${crypto.randomUUID()}`,
                    category: "OTHER",
                    unit: "BAG",
                    ...over,
                },
            })
            .then((i) => i.id);
    const sell = async (
        kind: "STOCK" | "FARM_MADE",
        items: Record<string, unknown>[],
        sale_date = new Date(),
    ) => {
        const sale = await SaleService.create({
            kind,
            sale_date,
            ...(kind === "STOCK" && { warehouse_id: wh }),
            paid_amount: 0,
            recorded_by_id: actor,
            items,
        } as never);
        saleIds.push(sale!.id);
        return sale!.items;
    };
    const costs = (lines: { item_id: string; cost_total: Prisma.Decimal | null }[]) =>
        lines.map((l) => l.cost_total?.toFixed(2) ?? null);

    beforeAll(async () => {
        wh = await sharedWarehouseId();
        actor = (
            await prisma.profiles.create({
                data: {
                    name: "Sale Cost Actor",
                    mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                    role: "ADMIN",
                },
            })
        ).id;
        bought = await item("Costed");
        neverBought = await item("Never Costed");
        litter = await item("Cost Litter", { category: "WASTE", unit: "KG", is_farm_made: true });
        await seedStock(bought, wh, 20);
        await seedStock(neverBought, wh, 20);
        // 10 BAG for 1000 plus a 100 charge: landed 1100, 110 a bag.
        purchaseId = (
            await prisma.purchase.create({
                data: {
                    warehouse_id: wh,
                    purchase_date: new Date(),
                    total_amount: 1000,
                    paid_amount: 0,
                    due_amount: 1000,
                    recorded_by_id: actor,
                },
            })
        ).id;
        await prisma.purchaseItem.create({
            data: {
                purchase_id: purchaseId,
                item_id: bought,
                quantity: 10,
                unit: "BAG",
                base_quantity: 10,
                unit_price: 100,
                total_price: 1000,
            },
        });
        await prisma.expense.create({
            data: {
                purchase_id: purchaseId,
                category: "TRANSPORT",
                cost_type: "STOCK",
                amount: 100,
                date: new Date(),
                recorded_by_id: actor,
            },
        });
    });

    afterAll(async () => {
        await prisma.saleItem.deleteMany({ where: { sale_id: { in: saleIds } } });
        await prisma.sale.deleteMany({ where: { id: { in: saleIds } } });
        await prisma.stockLedger.deleteMany({ where: { item_id: { in: [bought, neverBought] } } });
        await prisma.expense.deleteMany({ where: { purchase_id: purchaseId } });
        await prisma.purchaseItem.deleteMany({ where: { purchase_id: purchaseId } });
        await prisma.purchase.delete({ where: { id: purchaseId } });
        await prisma.item.deleteMany({ where: { id: { in: [bought, neverBought, litter] } } });
        await purgeAuditLog({ where: { changed_by_id: actor } });
        await prisma.profiles.delete({ where: { id: actor } });
    });

    test("a stock line costs its base quantity at the landed average; never-bought is unknown", async () => {
        const lines = await sell("STOCK", [
            { item_id: bought, quantity: 2, unit: "BAG", unit_price: 150 },
            { item_id: neverBought, quantity: 1, unit: "BAG", unit_price: 50 },
        ]);
        const of = (id: string) => costs(lines.filter((l) => l.item_id === id));
        expect(of(bought)).toEqual(["220.00"]);
        expect(of(neverBought)).toEqual([null]);
    });

    test("two lines of one item each carry their own cost", async () => {
        const lines = await sell("STOCK", [
            { item_id: bought, quantity: 1, unit: "BAG", unit_price: 150 },
            { item_id: bought, quantity: 3, unit: "BAG", unit_price: 150 },
        ]);
        expect(costs(lines).sort()).toEqual(["110.00", "330.00"]);
    });

    test("a farm-made line costs nothing", async () => {
        const lines = await sell("FARM_MADE", [
            { item_id: litter, quantity: 500, unit: "KG", unit_price: 2 },
        ]);
        expect(costs(lines)).toEqual(["0.00"]);
    });

    test("summary: gross profit covers only sales whose every line has a cost; the rest are counted as unknown", async () => {
        const day = new Date(Date.UTC(2008, 4, 1));
        const range = { date_from: day, date_to: new Date(Date.UTC(2008, 4, 2)) };
        // 300 that cost 220; 50 of unknown cost; 200 with one costed line (110) and one unknown; 1000 of litter (free).
        await sell("STOCK", [{ item_id: bought, quantity: 2, unit: "BAG", unit_price: 150 }], day);
        await sell("STOCK", [{ item_id: neverBought, quantity: 1, unit: "BAG", unit_price: 50 }], day);
        await sell(
            "STOCK",
            [
                { item_id: bought, quantity: 1, unit: "BAG", unit_price: 150 },
                { item_id: neverBought, quantity: 1, unit: "BAG", unit_price: 50 },
            ],
            day,
        );
        await sell("FARM_MADE", [{ item_id: litter, quantity: 500, unit: "KG", unit_price: 2 }], day);

        const s = await SaleService.summary(range);
        expect(s.count).toBe(4);
        expect(s.total_revenue).toBe("1550");
        // the fully costed sales' cost: 220 + 0 (the 110 on the mixed sale is left out with its sale)
        expect(s.cost_known).toBe("220.00");
        // (300 - 220) + (1000 - 0); the 50 and 200 sales have an unknown part, so they're left out
        expect(s.gross_profit).toBe("1080.00");
        expect(s.cost_unknown_count).toBe(2);
    });

    test("summary: nothing sold in the range reads as zero", async () => {
        const s = await SaleService.summary({
            date_from: new Date(Date.UTC(2007, 0, 1)),
            date_to: new Date(Date.UTC(2007, 0, 2)),
        });
        expect([s.cost_known, s.gross_profit, s.cost_unknown_count]).toEqual(["0.00", "0.00", 0]);
    });
});

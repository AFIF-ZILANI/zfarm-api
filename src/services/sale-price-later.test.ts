import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import prisma from "@lib/db";
import { sharedInstrumentId, sharedWarehouseId, seedStock } from "@lib/test-fixtures";
import { cleanCustomers, makeCustomer } from "@lib/customer-test-fixtures";
import { customerBalances } from "@lib/sale-money";
import { SaleService } from "./sale.service";
import { CounterSaleService } from "./counter-sale.service";
import { SaleReturnService } from "./sale-return.service";
import { AlertService } from "./alert.service";

// docs/superpowers/specs/2026-12-25-price-later-sales-design.md
describe("price-later sales", () => {
    let wh: string;
    let actor: string;
    let other: string;
    let instrument: string;
    let feed: string;
    let litter: string;
    const customers: string[] = [];
    const items: string[] = [];

    const newCustomer = async () => {
        const id = await makeCustomer();
        customers.push(id);
        return id;
    };
    const stockSale = (customer_id: string | undefined, over: Record<string, unknown> = {}) =>
        SaleService.create({
            kind: "STOCK",
            sale_date: new Date(),
            warehouse_id: wh,
            recorded_by_id: actor,
            paid_amount: 0,
            ...(customer_id && { customer_id }),
            items: [
                { item_id: feed, quantity: 2, unit: "BAG", unit_price: 100 },
                { item_id: litter, quantity: 5, unit: "BAG" },
            ],
            ...over,
        } as never);
    const advanceOf = async (c: string) => (await customerBalances(prisma, [c])).get(c)!.advance.toFixed(2);

    beforeAll(async () => {
        wh = await sharedWarehouseId();
        instrument = await sharedInstrumentId();
        const profile = (name: string) =>
            prisma.profiles.create({
                data: { name, mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`, role: "ADMIN" },
            });
        actor = (await profile("Price Later Admin")).id;
        other = (await profile("Other Manager")).id;
        for (const name of ["PL Feed", "PL Litter"]) {
            const item = await prisma.item.create({
                data: {
                    name: `${name} ${crypto.randomUUID()}`,
                    normalized_key: `${name} ${crypto.randomUUID()}`,
                    category: "OTHER",
                    unit: "BAG",
                } as never,
            });
            items.push(item.id);
            await seedStock(item.id, wh, 1000);
        }
        [feed, litter] = items as [string, string];
    });

    afterAll(async () => {
        await prisma.alerts.deleteMany({ where: { dedupe_key: { startsWith: "PRICE_PENDING:" } } });
        const sale_id = { in: (await prisma.sale.findMany({ where: { recorded_by_id: actor } })).map((s) => s.id) };
        await prisma.saleReturnItem.deleteMany({ where: { sale_return: { sale_id } } });
        await prisma.saleReturn.deleteMany({ where: { sale_id } });
        await prisma.saleItem.deleteMany({ where: { sale_id } });
        await cleanCustomers({ customers, accounts: [], profiles: [] });
        await prisma.stockLedger.deleteMany({ where: { item_id: { in: items } } });
        await prisma.item.deleteMany({ where: { id: { in: items } } });
        await cleanCustomers({ customers: [], accounts: [], profiles: [actor, other] });
    });

    test("saves with an unpriced line: stock leaves, total is the priced part, money is the customer's advance", async () => {
        const c = await newCustomer();
        const sale = await stockSale(c, { paid_amount: 900, paid_to_instrument_id: instrument });
        expect(sale.total.toString()).toBe("200");
        const litterLine = sale.items.find((l) => l.item_id === litter)!;
        expect(litterLine.unit_price.toString()).toBe("0");
        expect(await prisma.payment.count({ where: { ref_type: "SALE", ref_id: sale.id } })).toBe(0);
        expect(await advanceOf(c)).toBe("900.00");
        const detail = await SaleService.getById(sale.id);
        expect(detail.price_pending).toBe(true);
        expect(detail.items.find((l) => l.item_id === litter)!.price_pending).toBe(true);
        expect(detail.items.find((l) => l.item_id === feed)!.price_pending).toBe(false);
        const ledger = await prisma.stockLedger.count({ where: { ref_id: sale.id, item_id: litter, direction: "OUT" } });
        expect(ledger).toBeGreaterThan(0);
    });

    test("needs a customer and refuses a bill discount or a discount on an unpriced line", async () => {
        expect(stockSale(undefined)).rejects.toThrow(/customer/i);
        const c = await newCustomer();
        expect(stockSale(c, { discount_type: "FLAT", discount_value: 10 })).rejects.toThrow(/bill discount/i);
        const { createSaleSchema } = await import("@validators/sale.validator");
        const parsed = createSaleSchema.safeParse({
            sale_date: "2026-12-25",
            items: [{ item_id: feed, quantity: 1, unit: "BAG", discount_type: "FLAT", discount_value: 5 }],
        });
        expect(parsed.success).toBe(false);
    });

    test("setting prices works the total out again and uses the advance; the extra stays as advance", async () => {
        const c = await newCustomer();
        const sale = await stockSale(c, { paid_amount: 900, paid_to_instrument_id: instrument });
        const line = sale.items.find((l) => l.item_id === litter)!;
        const res = await SaleService.setPrices(
            sale.id,
            { lines: [{ id: line.id, unit_price: 120 }], discount_type: "FLAT", discount_value: 50 },
            actor,
        );
        // 2 x 100 + 5 x 120 = 800, less 50 = 750; the 900 advance pays it and 150 stays as advance.
        expect(res.sale.total.toString()).toBe("750");
        expect(res.advance_used).toBe("750.00");
        expect(res.sale.price_pending).toBe(false);
        expect(res.sale.due).toBe("0.00");
        expect(res.sale.paid).toBe("750.00");
        expect(await advanceOf(c)).toBe("150.00");
        expect(SaleService.setPrices(sale.id, { lines: [{ id: line.id, unit_price: 1 }] }, actor)).rejects.toThrow(
            /already has its prices/,
        );
    });

    test("an advance smaller than the bill leaves the rest due", async () => {
        const c = await newCustomer();
        const sale = await stockSale(c, { paid_amount: 300, paid_to_instrument_id: instrument });
        const line = sale.items.find((l) => l.item_id === litter)!;
        const res = await SaleService.setPrices(sale.id, { lines: [{ id: line.id, unit_price: 100 }] }, actor);
        expect(res.sale.total.toString()).toBe("700");
        expect(res.sale.due).toBe("400.00");
        expect(await advanceOf(c)).toBe("0.00");
    });

    test("every unpriced line must be priced, and only those", async () => {
        const c = await newCustomer();
        const sale = await stockSale(c);
        const priced = sale.items.find((l) => l.item_id === feed)!;
        expect(SaleService.setPrices(sale.id, { lines: [{ id: priced.id, unit_price: 5 }] }, actor)).rejects.toThrow(
            /waiting for a price/,
        );
    });

    test("returns wait for the price, but the sale can still be cancelled", async () => {
        const c = await newCustomer();
        const sale = await stockSale(c);
        const line = sale.items.find((l) => l.item_id === feed)!;
        expect(
            SaleReturnService.create(
                sale.id,
                { return_date: new Date(), reason: "x", lines: [{ sale_item_id: line.id, quantity: 1 }] } as never,
                actor,
            ),
        ).rejects.toThrow(/prices first/);
        await SaleReturnService.cancel(sale.id, { return_date: new Date(), reason: "wrong" } as never, actor);
        expect((await SaleService.getById(sale.id)).price_pending).toBe(false);
    });

    test("the list's Price pending filter finds it and the money statuses leave it out", async () => {
        const c = await newCustomer();
        const sale = await stockSale(c);
        const pending = await SaleService.getAll({ page: 1, limit: 100, customer_id: c, status: "PRICE_PENDING" });
        expect(pending.sales.map((s) => s.id)).toEqual([sale.id]);
        expect(pending.sales[0]!.price_pending).toBe(true);
        for (const status of ["UNPAID", "PART_PAID", "PAID"] as const) {
            const rows = await SaleService.getAll({ page: 1, limit: 100, customer_id: c, status });
            expect(rows.sales).toHaveLength(0);
        }
    });

    test("counter: an unpriced bottle-free basket saves, the advance is taken once, a manager prices only their own", async () => {
        const c = await newCustomer();
        const res = await CounterSaleService.create(
            {
                client_key: crypto.randomUUID(),
                sale_date: new Date(),
                customer_id: c,
                warehouse_id: wh,
                qr_lines: [],
                stock_lines: [{ item_id: litter, unit: "BAG", quantity: 3 }],
                paid_amount: 500,
                paid_to_instrument_id: instrument,
            },
            actor,
        );
        expect(res.total).toBe("0.00");
        expect(await advanceOf(c)).toBe("500.00");
        const [row] = (await CounterSaleService.recent(actor)).filter((r) => r.id === res.sales[0]!.id);
        expect(row!.price_pending).toBe(true);
        const detail = await CounterSaleService.detail(res.sales[0]!.id, actor);
        const id = detail.lines[0]!.id;
        expect(SaleService.setPrices(detail.id, { lines: [{ id, unit_price: 100 }] }, other, other)).rejects.toThrow(
            /not found/i,
        );
        const priced = await SaleService.setPrices(detail.id, { lines: [{ id, unit_price: 100 }] }, actor, actor);
        expect(priced.sale.due).toBe("0.00");
        expect(await advanceOf(c)).toBe("200.00");
    });

    test("an alert once a sale has waited 3 days for its price, gone once priced", async () => {
        const c = await newCustomer();
        const sale = await stockSale(c);
        await prisma.sale.update({
            where: { id: sale.id },
            data: { created_at: new Date(Date.now() - 4 * 86_400_000), sale_date: new Date(Date.now() - 4 * 86_400_000) },
        });
        await AlertService.runScan();
        const key = `PRICE_PENDING:${sale.id}`;
        expect((await prisma.alerts.findFirstOrThrow({ where: { dedupe_key: key } })).status).toBe("ACTIVE");
        const line = sale.items.find((l) => l.item_id === litter)!;
        await SaleService.setPrices(sale.id, { lines: [{ id: line.id, unit_price: 10 }] }, actor);
        await AlertService.runScan();
        expect((await prisma.alerts.findFirstOrThrow({ where: { dedupe_key: key } })).status).toBe("RESOLVED");
    }, 120_000); // the full scan reads every house and batch in the local DB
});

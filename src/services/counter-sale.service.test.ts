import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import prisma from "@lib/db";
import { sharedInstrumentId, sharedWarehouseId, seedStock } from "@lib/test-fixtures";
import { cleanCustomers, makeCustomer } from "@lib/customer-test-fixtures";
import type { CounterSaleInput } from "@validators/counter.validator";
import { CounterSaleService } from "./counter-sale.service";

describe("CounterSaleService.create", () => {
    let wh: string;
    let actor: string;
    let purchaseId: string;
    let instrument: string;
    let customer: string;
    let x: { id: string; name: string };
    let y: { id: string; name: string };
    let feed: { id: string; name: string };
    const itemIds: string[] = [];
    const customers: string[] = [];

    const newItem = async (name: string, over: Record<string, unknown>) => {
        const item = await prisma.item.create({
            data: {
                name: `${name} ${crypto.randomUUID()}`,
                normalized_key: `${name.toLowerCase()} ${crypto.randomUUID()}`,
                ...over,
            } as never,
        });
        itemIds.push(item.id);
        return item;
    };
    /** `count` sealed bottles of one lot, 100 each (the lot costs count * 100). */
    const lotOf = async (item_id: string, count: number) => {
        const lot = await prisma.purchaseItem.create({
            data: {
                purchase_id: purchaseId,
                item_id,
                quantity: count * 100,
                unit: "LITER",
                base_quantity: count * 100,
                unit_count: count,
                unit_price: 1,
                total_price: count * 100,
            },
        });
        const ids = Array.from({ length: count }, () => crypto.randomUUID());
        await prisma.stockUnit.createMany({
            data: ids.map((id) => ({ id, purchase_item_id: lot.id, status: "BOUND" as const })),
        });
        return ids;
    };
    const basket = (over: Partial<CounterSaleInput>): CounterSaleInput => ({
        client_key: crypto.randomUUID(),
        sale_date: new Date("2026-12-03"),
        qr_lines: [],
        stock_lines: [],
        paid_amount: 0,
        ...over,
    });
    const statusOf = async (id: string) =>
        (await prisma.stockUnit.findUniqueOrThrow({ where: { id } })).status;
    const salesWith = (key: string) => prisma.sale.count({ where: { client_key: key } });

    beforeAll(async () => {
        wh = await sharedWarehouseId();
        instrument = await sharedInstrumentId();
        actor = (
            await prisma.profiles.create({
                data: {
                    name: "Counter Manager",
                    mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                    role: "ADMIN",
                },
            })
        ).id;
        customer = await makeCustomer();
        customers.push(customer);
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
        const qr = { category: "MEDICINE", unit: "LITER", is_unit_tracked: true };
        x = await newItem("Counter X", qr);
        y = await newItem("Counter Y", qr);
        feed = await newItem("Counter Feed", { category: "OTHER", unit: "BAG" });
        await seedStock(feed.id, wh, 1000);
    });

    afterAll(async () => {
        const sales = (
            await prisma.sale.findMany({ where: { recorded_by_id: actor }, select: { id: true } })
        ).map((s) => s.id);
        await prisma.stockUnit.deleteMany({ where: { purchase_item: { purchase_id: purchaseId } } });
        await prisma.payment.deleteMany({ where: { ref_id: { in: sales } } });
        await prisma.saleItem.deleteMany({ where: { sale_id: { in: sales } } });
        await prisma.sale.deleteMany({ where: { id: { in: sales } } });
        await prisma.purchaseItem.deleteMany({ where: { purchase_id: purchaseId } });
        await prisma.purchase.delete({ where: { id: purchaseId } });
        await prisma.stockLedger.deleteMany({ where: { item_id: { in: itemIds } } });
        await prisma.item.deleteMany({ where: { id: { in: itemIds } } });
        await cleanCustomers({ customers, accounts: [], profiles: [actor] });
    });

    test("QR only saves one CODED sale with the bottles sold and each bottle's cost on the line", async () => {
        const [b1, b2] = (await lotOf(x.id, 2)) as [string, string];
        const res = await CounterSaleService.create(
            basket({
                qr_lines: [{ item_id: x.id, unit_price: 80, stock_unit_ids: [b1, b2] }],
                paid_amount: 160,
                paid_to_instrument_id: instrument,
            }),
            actor,
        );
        expect(res).toMatchObject({
            subtotal: "160.00",
            discount: "0.00",
            total: "160.00",
            paid: "160.00",
            due: "0.00",
            bottles: 2,
        });
        expect(res.sales).toHaveLength(1);
        expect(res.sales[0]).toMatchObject({ kind: "CODED", total: "160.00" });
        expect(await statusOf(b1)).toBe("SOLD");
        expect(await statusOf(b2)).toBe("SOLD");
        const line = await prisma.saleItem.findFirstOrThrow({ where: { sale_id: res.sales[0]!.id } });
        expect(line.quantity.toString()).toBe("2");
        expect(line.cost_total?.toString()).toBe("200");
        expect(await prisma.stockLedger.count({ where: { ref_id: { in: [b1, b2] }, direction: "OUT" } })).toBe(2);
        const pays = await prisma.payment.findMany({ where: { ref_id: res.sales[0]!.id } });
        expect(pays.map((p) => p.amount.toString())).toEqual(["160"]);
    });

    test("stock only saves one STOCK sale and takes the stock from the warehouse", async () => {
        const res = await CounterSaleService.create(
            basket({
                warehouse_id: wh,
                customer_id: customer,
                stock_lines: [{ item_id: feed.id, unit: "BAG", quantity: 3, unit_price: 12 }],
            }),
            actor,
        );
        expect(res).toMatchObject({ total: "36.00", paid: "0.00", due: "36.00", bottles: 0 });
        expect(res.sales[0]).toMatchObject({ kind: "STOCK", total: "36.00" });
        const out = await prisma.stockLedger.findFirstOrThrow({
            where: { ref_id: res.sales[0]!.id, direction: "OUT" },
        });
        expect(out.quantity.toString()).toBe("3");
    });

    test("a mixed basket makes two sales and one bill", async () => {
        const [b1] = (await lotOf(x.id, 1)) as [string];
        const res = await CounterSaleService.create(
            basket({
                warehouse_id: wh,
                qr_lines: [{ item_id: x.id, unit_price: 100, stock_unit_ids: [b1] }],
                stock_lines: [{ item_id: feed.id, unit: "BAG", quantity: 2, unit_price: 10 }],
                paid_amount: 120,
                paid_to_instrument_id: instrument,
            }),
            actor,
        );
        expect(res.sales.map((s) => s.kind)).toEqual(["CODED", "STOCK"]);
        expect(res).toMatchObject({ total: "120.00", paid: "120.00", due: "0.00", bottles: 1 });
    });

    test("a flat bill discount splits between the two sales", async () => {
        const [b1] = (await lotOf(x.id, 1)) as [string];
        const res = await CounterSaleService.create(
            basket({
                warehouse_id: wh,
                qr_lines: [{ item_id: x.id, unit_price: 100, stock_unit_ids: [b1] }],
                stock_lines: [{ item_id: feed.id, unit: "BAG", quantity: 20, unit_price: 10 }],
                discount: { type: "FLAT", value: 30 },
                paid_amount: 270,
                paid_to_instrument_id: instrument,
            }),
            actor,
        );
        expect(res).toMatchObject({ subtotal: "300.00", discount: "30.00", total: "270.00", due: "0.00" });
        const [qr, stock] = await Promise.all(
            res.sales.map((s) => prisma.sale.findUniqueOrThrow({ where: { id: s.id } })),
        );
        expect([qr!.discount_value?.toString(), qr!.total.toString()]).toEqual(["10", "90"]);
        expect([stock!.discount_value?.toString(), stock!.total.toString()]).toEqual(["20", "180"]);
    });

    test("payment fills the QR sale first", async () => {
        const [b1] = (await lotOf(x.id, 1)) as [string];
        const res = await CounterSaleService.create(
            basket({
                warehouse_id: wh,
                customer_id: customer,
                qr_lines: [{ item_id: x.id, unit_price: 600, stock_unit_ids: [b1] }],
                stock_lines: [{ item_id: feed.id, unit: "BAG", quantity: 40, unit_price: 10 }],
                paid_amount: 700,
                paid_to_instrument_id: instrument,
            }),
            actor,
        );
        expect(res).toMatchObject({ paid: "700.00", due: "300.00" });
        const paid = async (id: string) =>
            (await prisma.payment.findMany({ where: { ref_id: id } })).map((p) => p.amount.toString());
        expect(await paid(res.sales[0]!.id)).toEqual(["600"]);
        expect(await paid(res.sales[1]!.id)).toEqual(["100"]);
    });

    test("a line discount lowers the line total", async () => {
        const [b1] = (await lotOf(x.id, 1)) as [string];
        const res = await CounterSaleService.create(
            basket({
                qr_lines: [
                    {
                        item_id: x.id,
                        unit_price: 100,
                        discount: { type: "PERCENT", value: 10 },
                        stock_unit_ids: [b1],
                    },
                ],
                paid_amount: 90,
                paid_to_instrument_id: instrument,
            }),
            actor,
        );
        expect(res).toMatchObject({ subtotal: "100.00", discount: "10.00", total: "90.00" });
    });

    test("part payment with no customer is refused and nothing is written; full payment with none is saved", async () => {
        const [b1] = (await lotOf(x.id, 1)) as [string];
        const attempt = basket({
            qr_lines: [{ item_id: x.id, unit_price: 100, stock_unit_ids: [b1] }],
            paid_amount: 50,
            paid_to_instrument_id: instrument,
        });
        await expect(CounterSaleService.create(attempt, actor)).rejects.toMatchObject({
            status: 400,
            extensions: { fields: { customer_id: expect.any(String) } },
        });
        expect(await statusOf(b1)).toBe("BOUND");
        expect(await salesWith(attempt.client_key)).toBe(0);
        const paidInFull = await CounterSaleService.create(
            { ...attempt, client_key: crypto.randomUUID(), paid_amount: 100 },
            actor,
        );
        expect(paidInFull.due).toBe("0.00");
    });

    test("a sold bottle is named and nothing is saved", async () => {
        const [b1, b2] = (await lotOf(x.id, 2)) as [string, string];
        await prisma.stockUnit.update({ where: { id: b1 }, data: { status: "SOLD" } });
        const attempt = basket({
            qr_lines: [{ item_id: x.id, unit_price: 100, stock_unit_ids: [b1, b2] }],
            customer_id: customer,
        });
        const err = await CounterSaleService.create(attempt, actor).catch((e) => e);
        expect(err.status).toBe(409);
        expect(err.extensions.bottles).toEqual([{ id: b1, reason: "Already sold" }]);
        expect(err.message).toContain(x.name);
        expect(err.message).toContain(b1.slice(-7));
        expect(await statusOf(b2)).toBe("BOUND");
        expect(await salesWith(attempt.client_key)).toBe(0);
    });

    test("a bottle of another item is refused and named", async () => {
        const [yb] = (await lotOf(y.id, 1)) as [string];
        const err = await CounterSaleService.create(
            basket({
                qr_lines: [{ item_id: x.id, unit_price: 100, stock_unit_ids: [yb] }],
                customer_id: customer,
            }),
            actor,
        ).catch((e) => e);
        expect(err.status).toBe(409);
        expect(err.extensions.bottles[0].id).toBe(yb);
        expect(err.extensions.bottles[0].reason).toContain(y.name);
        expect(await statusOf(yb)).toBe("BOUND");
    });

    test("a stock shortfall rolls back the QR bottles of the same basket", async () => {
        const [b1] = (await lotOf(x.id, 1)) as [string];
        const attempt = basket({
            warehouse_id: wh,
            customer_id: customer,
            qr_lines: [{ item_id: x.id, unit_price: 100, stock_unit_ids: [b1] }],
            stock_lines: [{ item_id: feed.id, unit: "BAG", quantity: 999_999, unit_price: 10 }],
        });
        await expect(CounterSaleService.create(attempt, actor)).rejects.toMatchObject({ status: 409 });
        expect(await statusOf(b1)).toBe("BOUND");
        expect(await salesWith(attempt.client_key)).toBe(0);
        expect(await prisma.stockLedger.count({ where: { ref_id: b1 } })).toBe(0);
    });

    test("resending the same client_key returns the same bill and writes nothing new", async () => {
        const [b1] = (await lotOf(x.id, 1)) as [string];
        const attempt = basket({
            warehouse_id: wh,
            qr_lines: [{ item_id: x.id, unit_price: 100, stock_unit_ids: [b1] }],
            stock_lines: [{ item_id: feed.id, unit: "BAG", quantity: 1, unit_price: 10 }],
            paid_amount: 110,
            paid_to_instrument_id: instrument,
        });
        const first = await CounterSaleService.create(attempt, actor);
        const ids = first.sales.map((s) => s.id);
        const counts = async () => ({
            sales: await prisma.sale.count({ where: { recorded_by_id: actor } }),
            payments: await prisma.payment.count({ where: { ref_id: { in: ids } } }),
            ledger: await prisma.stockLedger.count({ where: { item_id: { in: itemIds } } }),
        });
        const before = await counts();
        const again = await CounterSaleService.create(attempt, actor);
        expect(again).toEqual(first);
        expect(await counts()).toEqual(before);
    });

    test("a discount larger than its line, or than the bill, is refused and nothing is written", async () => {
        const [b1] = (await lotOf(x.id, 1)) as [string];
        const line = { item_id: x.id, unit_price: 100, stock_unit_ids: [b1] };
        const common = { customer_id: customer };
        const lineBig = basket({
            ...common,
            qr_lines: [{ ...line, discount: { type: "FLAT", value: 500 } }],
        });
        await expect(CounterSaleService.create(lineBig, actor)).rejects.toMatchObject({ status: 400 });
        const billBig = basket({ ...common, qr_lines: [line], discount: { type: "FLAT", value: 500 } });
        await expect(CounterSaleService.create(billBig, actor)).rejects.toMatchObject({ status: 400 });
        expect(await statusOf(b1)).toBe("BOUND");
    });

    test("the same bottle twice, or one item on two QR lines, is refused", async () => {
        const [b1, b2] = (await lotOf(x.id, 2)) as [string, string];
        const twice = basket({
            customer_id: customer,
            qr_lines: [{ item_id: x.id, unit_price: 100, stock_unit_ids: [b1, b1] }],
        });
        await expect(CounterSaleService.create(twice, actor)).rejects.toMatchObject({ status: 400 });
        const split = basket({
            customer_id: customer,
            qr_lines: [
                { item_id: x.id, unit_price: 100, stock_unit_ids: [b1] },
                { item_id: x.id, unit_price: 90, stock_unit_ids: [b2] },
            ],
        });
        await expect(CounterSaleService.create(split, actor)).rejects.toMatchObject({ status: 400 });
        expect(await statusOf(b1)).toBe("BOUND");
        expect(await statusOf(b2)).toBe("BOUND");
    });
});

describe("CounterSaleService recent sales and detail", () => {
    let wh: string;
    let mine: string;
    let theirs: string;
    let instrument: string;
    let customer: string;
    let purchaseId: string;
    let x: string;
    let saved: { sales: { id: string }[] };
    let waitingSale: string;
    let otherSale: string;
    let oldSale: string;
    const customers: string[] = [];

    const rand = () => `+880${Math.floor(1e9 + Math.random() * 8e9)}`;
    const manager = async (name: string) =>
        (await prisma.profiles.create({ data: { name, mobile: rand(), role: "ADMIN" } })).id;
    const codedSale = async (recorded_by_id: string, sale_date: Date) =>
        (
            await prisma.sale.create({
                data: {
                    kind: "CODED",
                    sale_date,
                    total: 80,
                    paid_amount: 0,
                    due_amount: 80,
                    recorded_by_id,
                    items: { create: [{ item_id: x, quantity: 1, unit_price: 80, total_price: 80, cost_total: 55 }] },
                },
            })
        ).id;

    beforeAll(async () => {
        wh = await sharedWarehouseId();
        instrument = await sharedInstrumentId();
        mine = await manager("Counter Mine");
        theirs = await manager("Counter Theirs");
        customer = await makeCustomer();
        customers.push(customer);
        purchaseId = (
            await prisma.purchase.create({
                data: {
                    warehouse_id: wh,
                    purchase_date: new Date("2026-11-01"),
                    total_amount: 1000,
                    paid_amount: 0,
                    due_amount: 1000,
                    recorded_by_id: mine,
                },
            })
        ).id;
        x = (
            await prisma.item.create({
                data: {
                    name: `Recent X ${crypto.randomUUID()}`,
                    normalized_key: `recent x ${crypto.randomUUID()}`,
                    category: "MEDICINE",
                    unit: "LITER",
                    is_unit_tracked: true,
                },
            })
        ).id;
        const lot = await prisma.purchaseItem.create({
            data: {
                purchase_id: purchaseId,
                item_id: x,
                quantity: 100,
                unit: "LITER",
                base_quantity: 100,
                unit_count: 1,
                unit_price: 1,
                total_price: 100,
            },
        });
        const bottle = crypto.randomUUID();
        await prisma.stockUnit.create({ data: { id: bottle, purchase_item_id: lot.id, status: "BOUND" } });
        saved = await CounterSaleService.create(
            {
                client_key: crypto.randomUUID(),
                sale_date: new Date(),
                customer_id: customer,
                qr_lines: [
                    { item_id: x, unit_price: 100, discount: { type: "FLAT", value: 10 }, stock_unit_ids: [bottle] },
                ],
                stock_lines: [],
                paid_amount: 40,
                paid_to_instrument_id: instrument,
            },
            mine,
        );
        waitingSale = await codedSale(mine, new Date());
        otherSale = await codedSale(theirs, new Date());
        oldSale = await codedSale(mine, new Date(Date.now() - 31 * 86_400_000));
    });

    afterAll(async () => {
        const profiles = [mine, theirs];
        const sales = (
            await prisma.sale.findMany({ where: { recorded_by_id: { in: profiles } }, select: { id: true } })
        ).map((r) => r.id);
        await prisma.stockUnit.deleteMany({ where: { purchase_item: { purchase_id: purchaseId } } });
        await prisma.payment.deleteMany({ where: { ref_id: { in: sales } } });
        await prisma.saleItem.deleteMany({ where: { sale_id: { in: sales } } });
        await prisma.sale.deleteMany({ where: { id: { in: sales } } });
        await prisma.purchaseItem.deleteMany({ where: { purchase_id: purchaseId } });
        await prisma.purchase.delete({ where: { id: purchaseId } });
        await prisma.stockLedger.deleteMany({ where: { item_id: x } });
        await prisma.item.delete({ where: { id: x } });
        await cleanCustomers({ customers, accounts: [], profiles });
    });

    test("recent(): only this manager's sales from the last 30 days, newest first", async () => {
        const ids = (await CounterSaleService.recent(mine)).map((r) => r.id);
        expect(ids).toContain(saved.sales[0]!.id);
        expect(ids).toContain(waitingSale);
        expect(ids).not.toContain(otherSale);
        expect(ids).not.toContain(oldSale);
        expect((await CounterSaleService.recent(theirs)).map((r) => r.id)).toEqual([otherSale]);
    });

    test("recent(): waiting_scan is true for a QR sale with bottles left, false once they are all scanned", async () => {
        const rows = await CounterSaleService.recent(mine);
        expect(rows.find((r) => r.id === waitingSale)?.waiting_scan).toBe(true);
        expect(rows.find((r) => r.id === saved.sales[0]!.id)).toMatchObject({
            waiting_scan: false,
            total: "90.00",
            paid: "40.00",
            due: "50.00",
            status: "ACTIVE",
        });
    });

    test("detail(): lines at sold prices, discount, scan progress, the payment's account, the customer", async () => {
        const d = await CounterSaleService.detail(saved.sales[0]!.id, mine);
        expect(d.lines).toHaveLength(1);
        expect(d.lines[0]).toMatchObject({
            quantity: "1",
            unit_price: "100.00",
            discount_type: "FLAT",
            discount_value: "10.00",
            total_price: "90.00",
            scanned: 1,
        });
        expect(d.payments).toEqual([
            { date: expect.any(Date), amount: "40.00", account: "Shared Test Wallet" },
        ]);
        expect(d.customer_name).toBeTruthy();
    });

    test("detail(): another manager's sale is not found", async () => {
        await expect(CounterSaleService.detail(otherSale, mine)).rejects.toMatchObject({ status: 404 });
    });

    test("neither read carries the farm's cost", async () => {
        expect(JSON.stringify(await CounterSaleService.recent(mine))).not.toContain("cost_total");
        expect(JSON.stringify(await CounterSaleService.detail(waitingSale, mine))).not.toContain("cost_total");
        expect(JSON.stringify(await CounterSaleService.detail(saved.sales[0]!.id, mine))).not.toContain("cost");
    });
});

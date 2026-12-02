import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import prisma from "@lib/db";
import { saleMoney, customerBalance } from "@lib/sale-money";
import { getItemLocationBalance } from "@lib/stock-balance";
import { bottleCost } from "@lib/sale-cost";
import { sharedWarehouseId, seedStock } from "@lib/test-fixtures";
import {
    cleanCustomers,
    makeAccount,
    makeCustomer,
    makeProfile,
} from "@lib/customer-test-fixtures";
import { SaleService } from "./sale.service";
import { SaleScanService } from "./sale-scan.service";
import { SaleReturnService } from "./sale-return.service";
import { StockLedgerService } from "./stock-ledger.service";
import { PaymentInstrumentService } from "./payment-instrument.service";
import { PaymentService } from "./payment.service";
import { CustomerPaymentService } from "./customer-payment.service";
import { receiveInput } from "@validators/customer-payment.validator";
import { cancelSaleSchema, createSaleReturnSchema } from "@validators/sale-return.validator";
import { createPaymentSchema } from "@validators/payment.validator";

let wh: string;
let actor: string;
let account: string;
let customer: string;
let bag: string; // bought stock, sold by the BAG
let coded: string; // QR bottles
let farm: string; // farm-made
let purchaseId: string;
let lot: string[]; // five sealed bottles of `coded`
const saleIds: string[] = [];
const batchIds: string[] = [];
const extraCustomers: string[] = [];
const extraItems: string[] = [];
const extraAccounts: string[] = [];

const today = new Date();
const sell = async (over: Record<string, unknown>) => {
    const s = await SaleService.create({
        kind: "STOCK",
        sale_date: today,
        warehouse_id: wh,
        paid_amount: 0,
        recorded_by_id: actor,
        ...over,
    } as never);
    saleIds.push(s!.id);
    return s!;
};
const bags = (lines: [number, number][], over: Record<string, unknown> = {}) =>
    sell({
        items: lines.map(([quantity, unit_price]) => ({
            item_id: bag,
            quantity,
            unit: "BAG",
            unit_price,
        })),
        ...over,
    });
const ret = (sale_id: string, body: Record<string, unknown>) =>
    SaleReturnService.create(
        sale_id,
        createSaleReturnSchema.parse({ return_date: today, reason: "Came back", ...body }),
        actor,
    );
const cancelIt = (sale_id: string, body: Record<string, unknown> = {}) =>
    SaleReturnService.cancel(
        sale_id,
        cancelSaleSchema.parse({ return_date: today, reason: "Changed their mind", ...body }),
        actor,
    );
/** A QR sale of `quantity` packs at 80 each. */
const qr = (quantity: number, over: Record<string, unknown> = {}) =>
    sell({
        kind: "CODED",
        warehouse_id: undefined,
        items: [{ item_id: coded, quantity, unit_price: 80 }],
        ...over,
    });
/** `count` more sealed bottles of the QR item, 100 each, with the stock they came in as. */
const freshLot = async (count: number) => {
    const row = await prisma.purchaseItem.create({
        data: {
            purchase_id: purchaseId,
            item_id: coded,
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
        data: ids.map((id) => ({ id, purchase_item_id: row.id, status: "BOUND" as const })),
    });
    await prisma.stockLedger.create({
        data: {
            item_id: coded,
            quantity: count * 100,
            direction: "IN",
            reason: "PURCHASE",
            ref_type: "PURCHASE",
            ref_id: row.id,
            location_type: "WAREHOUSE",
            location_id: wh,
            idempotency_key: crypto.randomUUID(),
        },
    });
    return ids;
};
const lineOf = async (sale_id: string, i = 0) =>
    (await prisma.saleItem.findMany({ where: { sale_id }, orderBy: { id: "asc" } })).sort(
        (a, b) => Number(a.total_price) - Number(b.total_price),
    )[i]!;
const onHand = () =>
    prisma
        .$transaction((tx) => getItemLocationBalance(tx, bag, "WAREHOUSE", wh))
        .then((d) => d.toNumber());
const money = async (id: string) => (await saleMoney(prisma, [id])).get(id)!;
const cash = async () => (await PaymentInstrumentService.getBalance(account)).balance.toNumber();
const refusal = (p: Promise<unknown>) =>
    p.then(
        () => "ok",
        (e: { status?: number; message: string }) => `${e.status} ${e.message}`,
    );

beforeAll(async () => {
    wh = await sharedWarehouseId();
    actor = await makeProfile("Sale Return Actor");
    account = await makeAccount("Sale return account");
    customer = await makeCustomer();
    const item = (data: Record<string, unknown>) =>
        prisma.item
            .create({
                data: {
                    name: `Return ${crypto.randomUUID()}`,
                    normalized_key: `return ${crypto.randomUUID()}`,
                    category: "OTHER",
                    unit: "BAG",
                    ...data,
                },
            })
            .then((i) => i.id);
    bag = await item({});
    coded = await item({ category: "MEDICINE", unit: "LITER", is_unit_tracked: true });
    farm = await item({ is_farm_made: true });
    await seedStock(bag, wh, 1000);
    purchaseId = (
        await prisma.purchase.create({
            data: {
                warehouse_id: wh,
                purchase_date: new Date("2026-11-01"),
                total_amount: 500,
                paid_amount: 0,
                due_amount: 500,
                recorded_by_id: actor,
            },
        })
    ).id;
    const lotRow = await prisma.purchaseItem.create({
        data: {
            purchase_id: purchaseId,
            item_id: coded,
            quantity: 500,
            unit: "LITER",
            base_quantity: 500,
            unit_count: 5,
            unit_price: 1,
            total_price: 500,
        },
    });
    lot = Array.from({ length: 5 }, () => crypto.randomUUID());
    await prisma.stockUnit.createMany({
        data: lot.map((id) => ({ id, purchase_item_id: lotRow.id, status: "BOUND" as const })),
    });
    // A bottle's stock enters through its purchase.
    await prisma.stockLedger.create({
        data: {
            item_id: coded,
            quantity: 500,
            direction: "IN",
            reason: "PURCHASE",
            ref_type: "PURCHASE",
            ref_id: lotRow.id,
            location_type: "WAREHOUSE",
            location_id: wh,
            idempotency_key: crypto.randomUUID(),
        },
    });
});

afterAll(async () => {
    await prisma.payment.deleteMany({ where: { ref_id: { in: saleIds } } });
    await prisma.saleReturnItem.deleteMany({
        where: { sale_return: { sale_id: { in: saleIds } } },
    });
    await prisma.saleReturn.deleteMany({ where: { sale_id: { in: saleIds } } });
    await prisma.stockUnit.deleteMany({ where: { purchase_item: { purchase_id: purchaseId } } });
    await prisma.saleItem.deleteMany({ where: { sale_id: { in: saleIds } } });
    await prisma.sale.deleteMany({ where: { id: { in: saleIds } } });
    await prisma.batches.deleteMany({ where: { id: { in: batchIds } } });
    await prisma.purchaseItem.deleteMany({ where: { purchase_id: purchaseId } });
    await prisma.purchase.delete({ where: { id: purchaseId } });
    const items = [bag, coded, farm, ...extraItems];
    await prisma.stockLedger.deleteMany({ where: { item_id: { in: items } } });
    await prisma.item.deleteMany({ where: { id: { in: items } } });
    await cleanCustomers({
        customers: [customer, ...extraCustomers],
        accounts: [account, ...extraAccounts],
        profiles: [actor],
    });
});

describe("SaleReturnService", () => {
    test("STOCK: 2 of 5 bags go back where they left from, credited net of the sale discount", async () => {
        const s = await bags(
            [
                [5, 100],
                [5, 100],
            ],
            { discount_type: "FLAT", discount_value: 100 },
        );
        expect(s.total.toFixed(2)).toBe("900.00");
        const line = await lineOf(s.id);
        await prisma.saleItem.update({ where: { id: line.id }, data: { cost_total: 250 } });
        const before = await onHand();

        const r = await ret(s.id, { lines: [{ sale_item_id: line.id, quantity: 2 }] });
        expect(r.credit.toFixed(2)).toBe("180.00");
        expect(r.items).toHaveLength(1);
        expect(r.items[0]!.cost_back.toFixed(2)).toBe("100.00");
        expect(await onHand()).toBe(before + 2);
        const back = await prisma.stockLedger.findMany({
            where: { item_id: bag, reason: "SALE_RETURN", ref_id: s.id },
        });
        expect(back).toHaveLength(1);
        expect(back[0]).toMatchObject({
            direction: "IN",
            location_type: "WAREHOUSE",
            location_id: wh,
        });
        expect(back[0]!.quantity.toNumber()).toBe(2);

        const after = await prisma.saleItem.findUniqueOrThrow({ where: { id: line.id } });
        expect(after.returned_quantity.toNumber()).toBe(2);
        expect(after.cost_total!.toFixed(2)).toBe("150.00");
        const sale = await prisma.sale.findUniqueOrThrow({ where: { id: s.id } });
        expect(sale.returned_total.toFixed(2)).toBe("180.00");
        expect((await money(s.id)).due.toFixed(2)).toBe("720.00");
        expect((await PaymentService.outstandingForRef("SALE", s.id)).toFixed(2)).toBe("720.00");
        expect(await prisma.payment.count({ where: { ref_id: s.id } })).toBe(0);
        expect(await prisma.auditLog.count({ where: { record_id: r.id } })).toBe(1);
    });

    test("a return or a cancel can't be dated before the sale; the sale's own day is fine", async () => {
        const s = await bags([[2, 50]]);
        const line = await lineOf(s.id);
        const dayBefore = new Date(today.getTime() - 86_400_000);
        const want = "400 A return can't be dated before the sale";
        expect(
            await refusal(
                ret(s.id, {
                    return_date: dayBefore,
                    lines: [{ sale_item_id: line.id, quantity: 1 }],
                }),
            ),
        ).toBe(want);
        expect(await refusal(cancelIt(s.id, { return_date: dayBefore }))).toBe(want);
        expect(await prisma.saleReturn.count({ where: { sale_id: s.id } })).toBe(0);
        const ok = await ret(s.id, { lines: [{ sale_item_id: line.id, quantity: 1 }] });
        expect(ok.credit.toFixed(2)).toBe("50.00");
    });

    test("CODED: one scanned bottle back to BOUND where it was, one unscanned pack dropped", async () => {
        const s = await sell({
            kind: "CODED",
            warehouse_id: undefined,
            items: [{ item_id: coded, quantity: 5, unit_price: 80 }],
        });
        for (const id of lot.slice(0, 3)) await SaleScanService.scan(s.id, id, actor);
        const line = await lineOf(s.id);
        const cost = await prisma.$transaction((tx) => bottleCost(tx, lot[0]!));
        const costBefore = (await prisma.saleItem.findUniqueOrThrow({ where: { id: line.id } }))
            .cost_total!;

        await ret(s.id, { lines: [{ sale_item_id: line.id, bottle_ids: [lot[0]], unscanned: 1 }] });

        const unit = await prisma.stockUnit.findUniqueOrThrow({ where: { id: lot[0]! } });
        expect(unit).toMatchObject({
            status: "BOUND",
            sale_item_id: null,
            sold_at: null,
            sold_by_id: null,
        });
        const back = await prisma.stockLedger.findMany({
            where: { ref_id: lot[0]!, reason: "SALE_RETURN" },
        });
        expect(back).toHaveLength(1);
        expect(back[0]).toMatchObject({
            direction: "IN",
            location_type: "WAREHOUSE",
            location_id: wh,
        });
        expect(back[0]!.quantity.toNumber()).toBe(100);

        const after = await prisma.saleItem.findUniqueOrThrow({ where: { id: line.id } });
        expect(after.returned_quantity.toNumber()).toBe(2);
        expect(after.cost_total!.toFixed(2)).toBe(costBefore.minus(cost).toFixed(2));
        // 5 sold, 2 back, 2 still out: the phone needs one more scan.
        const view = await SaleScanService.get(s.id);
        expect(view.lines[0]).toMatchObject({ scanned: 2, quantity: 3 });
        expect((await SaleScanService.waiting()).some((w) => w.id === s.id)).toBe(true);

        // The bottle that came back can be sold again, whole.
        await SaleScanService.scan(s.id, lot[0]!, actor);
        const out = await prisma.stockLedger.findMany({
            where: { ref_id: lot[0]!, reason: "SALE" },
        });
        expect(out.map((o) => o.quantity.toNumber())).toEqual([100, 100]);
        expect((await SaleScanService.waiting()).some((w) => w.id === s.id)).toBe(false);

        // A bottle not on this line, or more unscanned than are left, is refused.
        expect(
            await refusal(ret(s.id, { lines: [{ sale_item_id: line.id, bottle_ids: [lot[4]] }] })),
        ).toStartWith("400");
        expect(await refusal(ret(s.id, { lines: [{ sale_item_id: line.id, unscanned: 1 }] }))).toBe(
            "409 Only 0 packs not yet scanned are left to return",
        );
    });

    test("an unpaid sale fully returned leaves nothing due and no money rows", async () => {
        const s = await bags([[3, 10]]);
        const line = await lineOf(s.id);
        await ret(s.id, { lines: [{ sale_item_id: line.id, quantity: 3 }] });
        const m = await money(s.id);
        expect([m.paid.toFixed(2), m.due.toFixed(2)]).toEqual(["0.00", "0.00"]);
        expect(await prisma.payment.count({ where: { ref_id: s.id } })).toBe(0);
        expect(await refusal(ret(s.id, { lines: [{ sale_item_id: line.id, quantity: 1 }] }))).toBe(
            "409 Only 0 left to return",
        );
    });

    test("money already paid goes back by refund or as the customer's advance", async () => {
        const s = await bags(
            [
                [5, 100],
                [5, 100],
            ],
            {
                discount_type: "FLAT",
                discount_value: 100,
                customer_id: customer,
                paid_amount: 900,
                paid_to_instrument_id: account,
            },
        );
        const line = await lineOf(s.id);
        const two = { lines: [{ sale_item_id: line.id, quantity: 2 }] };

        expect(await refusal(ret(s.id, two))).toBe("400 Say how the money goes back");

        let before = await cash();
        const r1 = await ret(s.id, {
            ...two,
            money_back: { how: "REFUND", instrument_id: account },
        });
        expect(r1.refund.toFixed(2)).toBe("180.00");
        const refund = await prisma.payment.findFirstOrThrow({
            where: { ref_type: "SALE_REFUND", ref_id: s.id },
        });
        expect(refund).toMatchObject({ direction: "OUTGOING", from_instrument_id: account });
        expect(refund.amount.toFixed(2)).toBe("180.00");
        expect((await cash()) - before).toBe(-180);
        let m = await money(s.id);
        expect([m.paid.toFixed(2), m.due.toFixed(2)]).toEqual(["720.00", "0.00"]);
        // Paying a bill sees the same due as the sale's own money fields.
        expect((await PaymentService.outstandingForRef("SALE", s.id)).toFixed(2)).toBe("0.00");

        const advanceBefore = (await customerBalance(prisma, customer)).advance.toNumber();
        before = await cash();
        const r2 = await ret(s.id, { ...two, money_back: { how: "ADVANCE" } });
        expect(r2.to_advance.toFixed(2)).toBe("180.00");
        expect((await customerBalance(prisma, customer)).advance.toNumber() - advanceBefore).toBe(
            180,
        );
        expect(await cash()).toBe(before);
        m = await money(s.id);
        expect([m.paid.toFixed(2), m.due.toFixed(2)]).toEqual(["540.00", "0.00"]);

        // A refund is only ever written by a return, never through POST /payments.
        expect(
            createPaymentSchema.safeParse({
                amount: 1,
                payment_date: today,
                ref_type: "SALE_REFUND",
                ref_id: s.id,
                from_instrument_id: account,
            }).success,
        ).toBe(false);
    });

    test("keep as advance needs a customer and a payment row to borrow the account from", async () => {
        const s = await bags([[2, 50]], { paid_amount: 100, paid_to_instrument_id: account });
        const line = await lineOf(s.id);
        expect(
            await refusal(
                ret(s.id, {
                    lines: [{ sale_item_id: line.id, quantity: 1 }],
                    money_back: { how: "ADVANCE" },
                }),
            ),
        ).toBe("400 A sale with no customer can only be refunded");

        // Paid before payments were rows: the stored paid_amount names no account.
        const legacy = await prisma.sale.create({
            data: {
                kind: "FARM_MADE",
                customer_id: customer,
                sale_date: today,
                total: 100,
                paid_amount: 100,
                due_amount: 0,
                recorded_by_id: actor,
                items: {
                    create: [
                        {
                            item_id: farm,
                            quantity: 1,
                            unit: "BAG",
                            unit_price: 100,
                            total_price: 100,
                        },
                    ],
                },
            },
            include: { items: true },
        });
        saleIds.push(legacy.id);
        expect((await money(legacy.id)).paid.toFixed(2)).toBe("100.00");
        expect(
            await refusal(
                ret(legacy.id, {
                    lines: [{ sale_item_id: legacy.items[0]!.id, quantity: 1 }],
                    money_back: { how: "ADVANCE" },
                }),
            ),
        ).toBe("400 Choose Refund and the account the money goes back from");
        // FARM_MADE: credit only, no stock moves.
        const r = await ret(legacy.id, {
            lines: [{ sale_item_id: legacy.items[0]!.id, quantity: 1 }],
            money_back: { how: "REFUND", instrument_id: account },
        });
        expect([r.credit.toFixed(2), r.refund.toFixed(2)]).toEqual(["100.00", "100.00"]);
        expect(await prisma.stockLedger.count({ where: { item_id: farm } })).toBe(0);
        const m = await money(legacy.id);
        expect([m.paid.toFixed(2), m.due.toFixed(2)]).toEqual(["0.00", "0.00"]);
    });

    test("customer payments a return depends on can't be removed", async () => {
        const id = await makeCustomer();
        extraCustomers.push(id);
        const s = await bags([[5, 100]], { customer_id: id });
        const line = await lineOf(s.id);
        const received = await CustomerPaymentService.receive(id, {
            ...receiveInput.parse({ amount: 500, payment_date: today, instrument_id: account }),
            recorded_by_id: actor,
        });
        const removeIt = (payment_id: string) =>
            refusal(CustomerPaymentService.remove(id, payment_id, "Entered twice", actor));

        // Kept as advance: the advance's CustomerPayment is tied to the return.
        const r = await ret(s.id, {
            lines: [{ sale_item_id: line.id, quantity: 1 }],
            money_back: { how: "ADVANCE" },
        });
        expect(r.advance_payment_id).not.toBeNull();
        expect(await removeIt(r.advance_payment_id!)).toBe(
            "409 This advance came from a return; give it back with Refund instead",
        );

        // Refunded: taking the receipt out would leave the sale paid less than nothing.
        await ret(s.id, {
            lines: [{ sale_item_id: line.id, quantity: 1 }],
            money_back: { how: "REFUND", instrument_id: account },
        });
        const before = await money(s.id);
        expect(await removeIt(received!.id)).toBe(
            "409 Some of this money was already given back on a sale return, so this payment can't be removed",
        );
        expect(await prisma.customerPayment.count({ where: { id: received!.id } })).toBe(1);
        const after = await money(s.id);
        expect([after.paid.toFixed(2), after.due.toFixed(2)]).toEqual([
            before.paid.toFixed(2),
            before.due.toFixed(2),
        ]);
    });

    test("STOCK: what comes back mirrors what left, whatever the item's units say now", async () => {
        const feed = await prisma.item.create({
            data: {
                name: `Return feed ${crypto.randomUUID()}`,
                normalized_key: `return feed ${crypto.randomUUID()}`,
                category: "OTHER",
                unit: "KG",
                itemUnits: { create: { unit: "BAG", factor_to_base: 50 } },
            },
        });
        extraItems.push(feed.id);
        await seedStock(feed.id, wh, 1000);
        const s = await sell({
            items: [{ item_id: feed.id, quantity: 4, unit: "BAG", unit_price: 10 }],
        });
        const line = await lineOf(s.id);
        const backIn = () =>
            prisma.stockLedger
                .findMany({
                    where: { ref_id: s.id, reason: "SALE_RETURN" },
                    orderBy: { occurred_at: "asc" },
                })
                .then((rows) => rows.map((r) => r.quantity.toNumber()));

        // The bag is re-weighed after the sale: the return still brings back what left (200 kg over 4 bags).
        await prisma.itemUnit.update({
            where: { item_id_unit: { item_id: feed.id, unit: "BAG" } },
            data: { factor_to_base: 40 },
        });
        await ret(s.id, { lines: [{ sale_item_id: line.id, quantity: 1 }] });
        expect(await backIn()).toEqual([50]);
        // The unit taken off the item doesn't block it either.
        await prisma.itemUnit.delete({
            where: { item_id_unit: { item_id: feed.id, unit: "BAG" } },
        });
        await ret(s.id, { lines: [{ sale_item_id: line.id, quantity: 3 }] });
        expect(await backIn()).toEqual([50, 150]);
    });

    test("no record of the stock leaving: refused, nothing written", async () => {
        const s = await bags([[2, 10]]);
        const line = await lineOf(s.id);
        await prisma.stockLedger.deleteMany({ where: { ref_type: "SALE", ref_id: s.id } });
        expect(
            await refusal(ret(s.id, { lines: [{ sale_item_id: line.id, quantity: 1 }] })),
        ).toStartWith("409");
        expect(
            (
                await prisma.saleItem.findUniqueOrThrow({ where: { id: line.id } })
            ).returned_quantity.toNumber(),
        ).toBe(0);

        const c = await sell({
            kind: "CODED",
            warehouse_id: undefined,
            items: [{ item_id: coded, quantity: 1, unit_price: 80 }],
        });
        const cl = await lineOf(c.id);
        // Marked sold without its ledger row.
        await prisma.stockUnit.update({
            where: { id: lot[4]! },
            data: { status: "SOLD", sale_item_id: cl.id, sold_at: today },
        });
        expect(
            await refusal(ret(c.id, { lines: [{ sale_item_id: cl.id, bottle_ids: [lot[4]] }] })),
        ).toStartWith("409");
        expect((await prisma.stockUnit.findUniqueOrThrow({ where: { id: lot[4]! } })).status).toBe(
            "SOLD",
        );
    });

    test("keep as advance refuses an account that has since been deactivated", async () => {
        const old = await makeAccount("Sale return old account");
        extraAccounts.push(old);
        const s = await bags([[2, 50]], {
            customer_id: customer,
            paid_amount: 100,
            paid_to_instrument_id: old,
        });
        await prisma.paymentInstrument.update({ where: { id: old }, data: { is_active: false } });
        expect(
            await refusal(
                ret(s.id, {
                    lines: [{ sale_item_id: (await lineOf(s.id)).id, quantity: 1 }],
                    money_back: { how: "ADVANCE" },
                }),
            ),
        ).toBe(
            "400 The account this sale was paid into is inactive — choose Refund and an active account",
        );
    });

    test("two returns at once can't both take the last of a line", async () => {
        const s = await bags([[5, 10]]);
        const line = await lineOf(s.id);
        const three = { lines: [{ sale_item_id: line.id, quantity: 3 }] };
        const results = await Promise.all([refusal(ret(s.id, three)), refusal(ret(s.id, three))]);
        expect(results.sort()).toEqual(["409 Only 2 left to return", "ok"]);
        const after = await prisma.saleItem.findUniqueOrThrow({ where: { id: line.id } });
        expect(after.returned_quantity.toNumber()).toBe(3);
    });

    test("returns in thirds add up to the total exactly", async () => {
        const s = await bags([[3, 33.33]], { discount_type: "PERCENT", discount_value: 10 });
        expect(s.total.toFixed(2)).toBe("89.99");
        const line = await lineOf(s.id);
        for (let i = 0; i < 3; i++)
            await ret(s.id, { lines: [{ sale_item_id: line.id, quantity: 1 }] });
        const sale = await prisma.sale.findUniqueOrThrow({ where: { id: s.id } });
        expect(sale.returned_total.toFixed(2)).toBe(sale.total.toFixed(2));
    });

    test("a closed batch or a cancelled sale is refused", async () => {
        const batch = await prisma.batches.create({
            data: {
                batch_code: `SR-${crypto.randomUUID()}`,
                breed: "CLASSIC",
                expected_selling_date: today,
                initial_chick_count: 10,
            },
        });
        batchIds.push(batch.id);
        const s = await bags([[2, 10]], { batch_id: batch.id });
        const line = await lineOf(s.id);
        const one = { lines: [{ sale_item_id: line.id, quantity: 1 }] };
        await prisma.batches.update({ where: { id: batch.id }, data: { status: "CLOSED" } });
        expect(await refusal(ret(s.id, one))).toStartWith("409");

        const c = await bags([[2, 10]]);
        await prisma.sale.update({ where: { id: c.id }, data: { status: "CANCELLED" } });
        expect(
            await refusal(
                ret(c.id, { lines: [{ sale_item_id: (await lineOf(c.id)).id, quantity: 1 }] }),
            ),
        ).toStartWith("409");
    });
    test("cancel: a part-scanned paid QR sale -- every bottle back, the paid money refunded, nothing due", async () => {
        const bottles = await freshLot(5);
        const s = await qr(5, {
            customer_id: customer,
            paid_amount: 200,
            paid_to_instrument_id: account,
        });
        const line = await lineOf(s.id);
        for (const id of bottles.slice(0, 3)) await SaleScanService.scan(s.id, id, actor);
        const before = await cash();

        expect(await refusal(cancelIt(s.id))).toBe("400 Say how the money goes back");
        expect(cancelSaleSchema.safeParse({ return_date: today, reason: " " }).success).toBe(false);
        const r = await cancelIt(s.id, { money_back: { how: "REFUND", instrument_id: account } });
        expect([r.credit.toFixed(2), r.refund.toFixed(2)]).toEqual(["400.00", "200.00"]);

        const units = await prisma.stockUnit.findMany({ where: { id: { in: bottles } } });
        expect(units.every((u) => u.status === "BOUND" && u.sale_item_id === null)).toBe(true);
        const where = (reason: "SALE" | "SALE_RETURN") => ({ ref_id: { in: bottles }, reason });
        const outs = await prisma.stockLedger.findMany({ where: where("SALE") });
        const ins = await prisma.stockLedger.findMany({ where: where("SALE_RETURN") });
        expect(ins).toHaveLength(3);
        // Each bottle comes back to the place it left from, in the size it left at.
        for (const i of ins) {
            const o = outs.find((r) => r.ref_id === i.ref_id)!;
            expect([i.direction, i.item_id, i.location_type, i.location_id]).toEqual([
                "IN",
                o.item_id,
                o.location_type,
                o.location_id,
            ]);
            expect(i.location_id).toBe(wh);
            expect(i.quantity.toNumber()).toBe(o.quantity.toNumber());
        }
        expect((await cash()) - before).toBe(-200);
        const m = await money(s.id);
        expect([m.paid.toFixed(2), m.due.toFixed(2)]).toEqual(["0.00", "0.00"]);
        const sale = await prisma.sale.findUniqueOrThrow({ where: { id: s.id } });
        expect(sale).toMatchObject({ status: "CANCELLED", cancel_reason: "Changed their mind" });
        expect(sale.cancelled_by_id).toBe(actor);
        expect(sale.cancelled_at).toBeInstanceOf(Date);
        expect(sale.returned_total.toFixed(2)).toBe("400.00");
        const after = await prisma.saleItem.findUniqueOrThrow({ where: { id: line.id } });
        expect(after.returned_quantity.toNumber()).toBe(5);
        expect(after.cost_total!.toFixed(2)).toBe("0.00");
        const audits = await prisma.auditLog.findMany({
            where: { record_id: s.id, table_name: "Sale", action: "UPDATE" },
        });
        expect(audits.map((a) => a.note)).toEqual(["Sale cancelled: Changed their mind"]);
        expect(await prisma.auditLog.count({ where: { record_id: r.id } })).toBe(1);
    });

    test("after unscanned packs are returned the line is full at what's left", async () => {
        const bottles = await freshLot(5);
        const s = await qr(5);
        const line = await lineOf(s.id);
        for (const id of bottles.slice(0, 3)) await SaleScanService.scan(s.id, id, actor);
        await ret(s.id, { lines: [{ sale_item_id: line.id, unscanned: 2 }] });
        const attempt = SaleScanService.scan(s.id, bottles[3]!, actor);
        await expect(attempt).rejects.toMatchObject({ status: 409 });
        await expect(attempt).rejects.toThrow(/^All 3 .* packs are already scanned$/);
        expect(await SaleScanService.get(s.id)).toMatchObject({
            lines: [{ scanned: 3, quantity: 3 }],
        });
        expect((await SaleScanService.waiting()).some((w) => w.id === s.id)).toBe(false);
    });

    test("cancel: a STOCK sale already part returned takes back only what's left", async () => {
        const s = await bags(
            [
                [5, 100],
                [3, 50],
            ],
            { discount_type: "FLAT", discount_value: 50 },
        );
        const line = await lineOf(s.id, 1);
        const before = await onHand(); // 8 bags are out
        await ret(s.id, { lines: [{ sale_item_id: line.id, quantity: 2 }] });
        await cancelIt(s.id);

        expect(await onHand()).toBe(before + 8);
        const sale = await prisma.sale.findUniqueOrThrow({ where: { id: s.id } });
        expect(sale.status).toBe("CANCELLED");
        expect(sale.returned_total.toFixed(2)).toBe(sale.total.toFixed(2));
        const lines = await prisma.saleItem.findMany({ where: { sale_id: s.id } });
        expect(lines.every((l) => l.returned_quantity.equals(l.quantity))).toBe(true);
        const back = await prisma.stockLedger.aggregate({
            where: { ref_id: s.id, item_id: bag, reason: "SALE_RETURN" },
            _sum: { quantity: true },
        });
        expect(back._sum.quantity!.toNumber()).toBe(8);
        // Unpaid: no money rows at all.
        expect(await prisma.payment.count({ where: { ref_id: s.id } })).toBe(0);
        expect(await refusal(cancelIt(s.id))).toBe(
            "409 This sale is cancelled -- nothing more can come back",
        );
    });

    test("cancel: keep the paid money as the customer's advance", async () => {
        const id = await makeCustomer();
        extraCustomers.push(id);
        const s = await bags([[2, 100]], {
            customer_id: id,
            paid_amount: 200,
            paid_to_instrument_id: account,
        });
        const before = await cash();
        const r = await cancelIt(s.id, { money_back: { how: "ADVANCE" } });
        expect([r.refund.toFixed(2), r.to_advance.toFixed(2)]).toEqual(["0.00", "200.00"]);
        expect((await customerBalance(prisma, id)).advance.toNumber()).toBe(200);
        expect(await cash()).toBe(before);
    });

    test("cancel: a sale with nothing left to return can't be cancelled", async () => {
        const s = await bags([[2, 10]]);
        await ret(s.id, { lines: [{ sale_item_id: (await lineOf(s.id)).id, quantity: 2 }] });
        expect(await refusal(cancelIt(s.id))).toBe(
            "409 Everything on this sale already came back -- there's nothing left to cancel",
        );
        expect((await prisma.sale.findUniqueOrThrow({ where: { id: s.id } })).status).toBe(
            "ACTIVE",
        );
    });

    test("cancel and a scan racing: no bottle stays sold on the cancelled sale", async () => {
        const bottles = await freshLot(3);
        const s = await qr(3);
        const line = await lineOf(s.id);
        await SaleScanService.scan(s.id, bottles[0]!, actor);
        const [scan] = await Promise.allSettled([
            SaleScanService.scan(s.id, bottles[1]!, actor),
            cancelIt(s.id),
        ]);
        if (scan.status === "rejected")
            expect(scan.reason).toMatchObject({ status: 409, message: "This sale was cancelled" });
        expect((await prisma.sale.findUniqueOrThrow({ where: { id: s.id } })).status).toBe(
            "CANCELLED",
        );
        expect(await prisma.stockUnit.count({ where: { sale_item_id: line.id } })).toBe(0);
        expect(
            await prisma.stockUnit.count({ where: { id: { in: bottles }, status: "SOLD" } }),
        ).toBe(0);
        // No cost left on a line with nothing out.
        const lines = await prisma.saleItem.findMany({ where: { sale_id: s.id } });
        expect(lines.map((l) => l.cost_total!.toFixed(2))).toEqual(["0.00"]);
        // Every bottle that went out came back.
        const rows = await prisma.stockLedger.groupBy({
            by: ["reason"],
            where: { ref_id: { in: bottles }, reason: { in: ["SALE", "SALE_RETURN"] } },
            _count: { _all: true },
        });
        const n = (reason: string) => rows.find((r) => r.reason === reason)?._count._all ?? 0;
        expect(n("SALE_RETURN")).toBe(n("SALE"));
    });

    test("a scan that commits while a cancel waits for the line lock: its bottle and cost are taken back", async () => {
        const bottles = await freshLot(3);
        const s = await qr(3);
        const line = await lineOf(s.id);
        await SaleScanService.scan(s.id, bottles[0]!, actor);

        // Another transaction holds the line's scan lock, as a scan in flight does.
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        let held!: () => void;
        const isHeld = new Promise<void>((r) => (held = r));
        const holder = prisma.$transaction(
            async (tx) => {
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${line.id}, 0))`;
                held();
                await gate;
            },
            { timeout: 30000 },
        );
        await isHeld;
        const cancelled = cancelIt(s.id);
        const waiting = async () =>
            (
                await prisma.$queryRaw<
                    { n: bigint }[]
                >`SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`
            )[0]!.n > 0n;
        for (let i = 0; i < 100 && !(await waiting()); i++) await Bun.sleep(50);
        expect(await waiting()).toBe(true);

        // What the scan does, committed while the cancel is stuck behind the lock.
        await prisma.$transaction(async (tx) => {
            await StockLedgerService.record(tx, {
                item_id: coded,
                quantity: 100,
                direction: "OUT",
                reason: "SALE",
                ref_type: "SALE",
                ref_id: bottles[1]!,
                location_type: "WAREHOUSE",
                location_id: wh,
            });
            await tx.stockUnit.update({
                where: { id: bottles[1]! },
                data: { status: "SOLD", sale_item_id: line.id, sold_at: today, sold_by_id: actor },
            });
            await tx.saleItem.update({
                where: { id: line.id },
                data: { cost_total: { increment: await bottleCost(tx, bottles[1]!) } },
            });
        });
        release();
        await holder;
        const r = await cancelled;

        expect(r.items[0]!.stock_unit_ids.sort()).toEqual([bottles[0]!, bottles[1]!].sort());
        const after = await prisma.saleItem.findUniqueOrThrow({ where: { id: line.id } });
        expect(after.cost_total!.toFixed(2)).toBe("0.00");
        expect(after.returned_quantity.toNumber()).toBe(3);
        const units = await prisma.stockUnit.findMany({ where: { id: { in: bottles } } });
        expect(units.every((u) => u.status === "BOUND" && u.sale_item_id === null)).toBe(true);
    });

    test("a line in other units can't bring back more than the sale took out", async () => {
        const feed = await prisma.item.create({
            data: {
                name: `Return mixed ${crypto.randomUUID()}`,
                normalized_key: `return mixed ${crypto.randomUUID()}`,
                category: "OTHER",
                unit: "KG",
                itemUnits: { create: { unit: "BAG", factor_to_base: 50 } },
            },
        });
        extraItems.push(feed.id);
        await seedStock(feed.id, wh, 1000);
        // 4 bags (200 kg) + 50 kg + 50 kg: one OUT row of 300 kg for the item.
        const s = await sell({
            items: [
                { item_id: feed.id, quantity: 4, unit: "BAG", unit_price: 10 },
                { item_id: feed.id, quantity: 50, unit: "KG", unit_price: 1 },
                { item_id: feed.id, quantity: 50, unit: "KG", unit_price: 2 },
            ],
        });
        const [bagLine, kgLine] = [await lineOf(s.id, 0), await lineOf(s.id, 1)];
        const backIn = () =>
            prisma.stockLedger
                .findMany({
                    where: { ref_id: s.id, reason: "SALE_RETURN" },
                    orderBy: { occurred_at: "asc" },
                })
                .then((rows) => rows.map((r) => r.quantity.toNumber()));

        // The bag is re-weighed after the sale: 4 bags now convert to 400 kg, but only 300 left.
        await prisma.itemUnit.update({
            where: { item_id_unit: { item_id: feed.id, unit: "BAG" } },
            data: { factor_to_base: 100 },
        });
        await ret(s.id, { lines: [{ sale_item_id: bagLine.id, quantity: 4 }] });
        expect(await backIn()).toEqual([300]);

        // The row is used up: the rest of the item can't be put back, and nothing is written.
        expect(
            await refusal(ret(s.id, { lines: [{ sale_item_id: kgLine.id, quantity: 50 }] })),
        ).toBe("409 All the stock this sale took out has already been put back");
        expect(await backIn()).toEqual([300]);
        expect(
            (
                await prisma.saleItem.findUniqueOrThrow({ where: { id: kgLine.id } })
            ).returned_quantity.toNumber(),
        ).toBe(0);
    });
});

describe("SaleReturnService final-review fixes", () => {
    test("the same client_key twice saves one return and puts the stock back once", async () => {
        const s = await bags([[5, 10]]);
        const line = await lineOf(s.id);
        const key = crypto.randomUUID();
        const before = await onHand();
        const body = { client_key: key, lines: [{ sale_item_id: line.id, quantity: 2 }] };
        const a = await ret(s.id, body);
        const b = await ret(s.id, body);
        expect(b.id).toBe(a.id);
        expect(await prisma.saleReturn.count({ where: { client_key: key } })).toBe(1);
        expect(await onHand()).toBe(before + 2);
        const after = await prisma.saleItem.findUniqueOrThrow({ where: { id: line.id } });
        expect(after.returned_quantity.toNumber()).toBe(2);
        expect(
            await prisma.stockLedger.count({ where: { ref_id: s.id, reason: "SALE_RETURN" } }),
        ).toBe(1);
    });

    test("two sends of the same client_key at once save one return", async () => {
        const s = await bags([[5, 10]]);
        const line = await lineOf(s.id);
        const key = crypto.randomUUID();
        const before = await onHand();
        const body = { client_key: key, lines: [{ sale_item_id: line.id, quantity: 1 }] };
        const [a, b] = await Promise.all([ret(s.id, body), ret(s.id, body)]);
        expect(a.id).toBe(b.id);
        expect(await prisma.saleReturn.count({ where: { client_key: key } })).toBe(1);
        expect(await onHand()).toBe(before + 1);
        const after = await prisma.saleItem.findUniqueOrThrow({ where: { id: line.id } });
        expect(after.returned_quantity.toNumber()).toBe(1);
    });

    test("no client_key still returns every time; a client_key must be a uuid", async () => {
        const s = await bags([[5, 10]]);
        const line = await lineOf(s.id);
        const one = { lines: [{ sale_item_id: line.id, quantity: 1 }] };
        const a = await ret(s.id, one);
        const b = await ret(s.id, one);
        expect(b.id).not.toBe(a.id);
        const base = { return_date: today, reason: "x", lines: one.lines };
        expect(
            createSaleReturnSchema.safeParse({ ...base, client_key: crypto.randomUUID() }).success,
        ).toBe(true);
        expect(createSaleReturnSchema.safeParse({ ...base, client_key: "nope" }).success).toBe(
            false,
        );
    });

    test("a QR line returned to zero ends at zero cost even if the lot's charges changed", async () => {
        const bottles = await freshLot(2);
        const s = await qr(2);
        const line = await lineOf(s.id);
        for (const id of bottles) await SaleScanService.scan(s.id, id, actor);
        // The lot's charges fell after the scan: a bottle now costs less than was added to the line.
        await prisma.saleItem.update({
            where: { id: line.id },
            data: { cost_total: { increment: 37 } },
        });
        await ret(s.id, { lines: [{ sale_item_id: line.id, bottle_ids: bottles }] });
        const after = await prisma.saleItem.findUniqueOrThrow({ where: { id: line.id } });
        expect(after.cost_total!.toFixed(2)).toBe("0.00");
    });

    test("a QR cancel ends the line at zero cost too", async () => {
        const bottles = await freshLot(3);
        const s = await qr(3);
        const line = await lineOf(s.id);
        for (const id of bottles.slice(0, 2)) await SaleScanService.scan(s.id, id, actor);
        await prisma.saleItem.update({
            where: { id: line.id },
            data: { cost_total: { increment: 11 } },
        });
        await cancelIt(s.id);
        const after = await prisma.saleItem.findUniqueOrThrow({ where: { id: line.id } });
        expect(after.cost_total!.toFixed(2)).toBe("0.00");
    });

    test("a part return of a QR line still takes only the bottles' cost", async () => {
        const bottles = await freshLot(2);
        const s = await qr(2);
        const line = await lineOf(s.id);
        for (const id of bottles) await SaleScanService.scan(s.id, id, actor);
        const cost = await prisma.$transaction((tx) => bottleCost(tx, bottles[0]!));
        const before = (await prisma.saleItem.findUniqueOrThrow({ where: { id: line.id } }))
            .cost_total!;
        await ret(s.id, { lines: [{ sale_item_id: line.id, bottle_ids: [bottles[0]] }] });
        const after = await prisma.saleItem.findUniqueOrThrow({ where: { id: line.id } });
        expect(after.cost_total!.toFixed(2)).toBe(before.minus(cost).toFixed(2));
    });

    test("a return or a cancel can't be dated after the farm's today", async () => {
        const s = await bags([[2, 50]]);
        const line = await lineOf(s.id);
        const tomorrow = new Date(today.getTime() + 2 * 86_400_000);
        const want = "400 A return can't be dated in the future";
        expect(
            await refusal(
                ret(s.id, {
                    return_date: tomorrow,
                    lines: [{ sale_item_id: line.id, quantity: 1 }],
                }),
            ),
        ).toBe(want);
        expect(await refusal(cancelIt(s.id, { return_date: tomorrow }))).toBe(want);
        expect(await prisma.saleReturn.count({ where: { sale_id: s.id } })).toBe(0);
        const ok = await ret(s.id, { lines: [{ sale_item_id: line.id, quantity: 1 }] });
        expect(ok.credit.toFixed(2)).toBe("50.00");
    });
});

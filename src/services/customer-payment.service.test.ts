import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import prisma from "@lib/db";
import { customerBalance } from "@lib/sale-money";
import { FinanceService } from "./finance.service";
import { PaymentInstrumentService } from "./payment-instrument.service";
import { PaymentService } from "./payment.service";
import { CustomerPaymentService } from "./customer-payment.service";
import {
    openingSchema,
    receiveInput,
    refundSchema,
    useAdvanceSchema,
} from "@validators/customer-payment.validator";
import {
    cleanCustomers,
    makeAccount,
    makeBirdSale,
    makeCustomer,
    makeProfile,
    makeSale,
} from "@lib/customer-test-fixtures";
import { cleanReturnedSales, makeReturnedSale } from "@lib/returned-sale-fixture";
import { listPaymentsQuerySchema } from "@validators/payment.validator";

// 2011: a year no other fixture uses.
const at = (d: number, m = 11) => new Date(Date.UTC(2011, m - 1, d));
let profileId: string;
let account: string;
const customers: string[] = [];
const returned: string[] = [];
const customer = async (over = {}) => {
    const id = await makeCustomer(over);
    customers.push(id);
    return id;
};

beforeAll(async () => {
    profileId = await makeProfile("Customer Pay");
    account = await makeAccount("Customer pay A");
});
afterAll(async () => {
    await cleanReturnedSales(returned);
    await cleanCustomers({ customers, accounts: [account], profiles: [profileId] });
});

const receive = (id: string, amount: number, over: Record<string, unknown> = {}) =>
    CustomerPaymentService.receive(id, {
        ...receiveInput.parse({ amount, payment_date: at(20), instrument_id: account, ...over }),
        recorded_by_id: profileId,
    });
const refund = (id: string, amount: number) =>
    CustomerPaymentService.refund(id, {
        ...refundSchema.parse({ amount, payment_date: at(21), instrument_id: account }),
        recorded_by_id: profileId,
    });
const useAdvance = (id: string, t: Record<string, unknown>) =>
    CustomerPaymentService.useAdvance(id, useAdvanceSchema.parse(t), profileId);
const remove = (id: string, payment: string, reason = "Entered twice") =>
    CustomerPaymentService.remove(id, payment, reason, profileId);
const sale = (id: string, total: number, d: number) => makeSale(id, profileId, total, at(d));
const birdSale = (id: string, total: number, d: number) =>
    makeBirdSale(id, profileId, total, at(d));
const due = async (ref_type: "SALE" | "BIRD_SALE", id: string) =>
    (await PaymentService.outstandingForRef(ref_type, id)).toNumber();
const balance = async () => (await PaymentInstrumentService.getBalance(account)).balance.toNumber();
const status = (p: Promise<unknown>) =>
    p.then(
        () => "ok",
        (e: { status?: number; message: string }) => e.status ?? `raw: ${e.message}`,
    );
const groupsAddUp = async (customer_id: string) => {
    const groups = await prisma.customerPayment.findMany({
        where: { customer_id },
        include: { payments: true },
    });
    for (const g of groups)
        expect(g.payments.reduce((s, p) => s + Math.round(Number(p.amount) * 100), 0)).toBe(
            Math.round(Number(g.amount) * 100),
        );
    return groups.length;
};
/** Old balance 500, sale A (Nov 1, 300), bird sale B (Nov 5, 400). */
const setup = async () => {
    const id = await customer({ opening_due: 500, opening_date: at(1, 10) });
    return { id, a: await sale(id, 300, 1), b: await birdSale(id, 400, 5) };
};

describe("receive", () => {
    test("old balance, then sales oldest first across both tables", async () => {
        const { id, a, b } = await setup();
        const before = await balance();
        const p = await receive(id, 1000);
        expect(p!.payments.map((x) => [x.ref_type, x.ref_id, Number(x.amount)]).sort()).toEqual([
            ["BIRD_SALE", b, 200],
            ["CUSTOMER_OPENING", id, 500],
            ["SALE", a, 300],
        ]);
        expect(p!.payments.every((x) => x.direction === "INCOMING")).toBe(true);
        expect((await balance()) - before).toBe(1000);
        expect(await CustomerPaymentService.dues(id)).toMatchObject({
            opening_left: "0.00",
            advance: "0.00",
            bills: [{ id: b, ref_type: "BIRD_SALE", total: "400.00", due: "200.00" }],
        });
        expect(await groupsAddUp(id)).toBe(1);
    });
    test("an older bird sale is paid before a newer sale", async () => {
        const id = await customer();
        const newer = await sale(id, 300, 9);
        const older = await birdSale(id, 300, 2);
        await receive(id, 400);
        expect([await due("BIRD_SALE", older), await due("SALE", newer)]).toEqual([0, 200]);
    });
    test("a returned sale's bill is what's left of it: net total, and a payment takes only that", async () => {
        const id = await customer();
        // 900 with a bag (180) back, 500 paid: 220 left.
        const sold = await makeReturnedSale({
            actor: profileId,
            account,
            date: at(10),
            paid: 500,
            customer_id: id,
        });
        returned.push(sold);
        expect(await CustomerPaymentService.dues(id)).toMatchObject({
            advance: "0.00",
            bills: [{ id: sold, ref_type: "SALE", total: "720.00", due: "220.00" }],
        });
        const p = await receive(id, 300);
        expect(p!.payments.map((x) => [x.ref_type, x.ref_id, Number(x.amount)]).sort()).toEqual([
            ["CUSTOMER_ADVANCE", id, 80],
            ["SALE", sold, 220],
        ]);
        // Paid in full, then refunded what came back: nothing left to pay.
        const settled = await customer();
        returned.push(
            await makeReturnedSale({
                actor: profileId,
                account,
                date: at(10),
                customer_id: settled,
            }),
        );
        expect((await CustomerPaymentService.dues(settled)).bills).toEqual([]);
    });
    test("over the dues is an advance, and the advance pays a new sale without cash", async () => {
        const { id } = await setup();
        await receive(id, 1500);
        expect((await CustomerPaymentService.dues(id)).advance).toBe("300.00");
        const c = await sale(id, 200, 25);
        const before = await balance();
        expect(await useAdvance(id, { ref_type: "SALE", ref_id: c, amount: 200 })).toEqual({
            used: "200.00",
            advance: "100.00",
        });
        expect(await due("SALE", c)).toBe(0);
        expect(await balance()).toBe(before);
        expect((await CustomerPaymentService.dues(id)).advance).toBe("100.00");
        expect(await groupsAddUp(id)).toBe(1);
        // Beyond the advance, another customer's sale, a sale paid off: refused.
        const d = await sale(id, 500, 26);
        expect(await status(useAdvance(id, { ref_type: "SALE", ref_id: d, amount: 100.01 }))).toBe(
            400,
        );
        const other = await sale(await customer(), 50, 1);
        expect(await status(useAdvance(id, { ref_type: "SALE", ref_id: other, amount: 10 }))).toBe(
            400,
        );
        expect(await status(useAdvance(id, { ref_type: "SALE", ref_id: c, amount: 10 }))).toBe(400);
        expect(
            useAdvanceSchema.safeParse({ ref_type: "SALE", ref_id: null, amount: 1 }).success,
        ).toBe(false);
    });
    test("an advance can settle the old balance", async () => {
        const id = await customer();
        await receive(id, 300);
        await CustomerPaymentService.setOpening(
            id,
            openingSchema.parse({ opening_due: 200, opening_date: at(1, 10) }),
            profileId,
        );
        await useAdvance(id, { ref_type: "CUSTOMER_OPENING", ref_id: null, amount: 200 });
        expect(await CustomerPaymentService.dues(id)).toMatchObject({
            opening_left: "0.00",
            advance: "100.00",
        });
    });
    test("an edited split pays only what it names; bad splits write nothing", async () => {
        const { id, a, b } = await setup();
        const other = await sale(await customer(), 300, 1);
        const split = (...x: [string, string | null, number][]) => ({
            split: x.map(([ref_type, ref_id, amount]) => ({ ref_type, ref_id, amount })),
        });
        expect(await status(receive(id, 100, split(["SALE", a, 150])))).toBe(400);
        expect(await status(receive(id, 500, split(["SALE", a, 301])))).toBe(400);
        expect(await status(receive(id, 500, split(["BIRD_SALE", a, 10])))).toBe(400);
        expect(await status(receive(id, 500, split(["SALE", other, 10])))).toBe(400);
        expect(await status(receive(id, 500, split(["SALE", a, 10], ["SALE", a, 10])))).toBe(400);
        expect(await status(receive(id, 900, split(["CUSTOMER_OPENING", null, 501])))).toBe(400);
        expect(await status(receive(crypto.randomUUID(), 10))).toBe(404);
        expect(await groupsAddUp(id)).toBe(0);

        await receive(id, 250, split(["BIRD_SALE", b, 200]));
        expect([await due("SALE", a), await due("BIRD_SALE", b)]).toEqual([300, 200]);
        expect(await CustomerPaymentService.dues(id)).toMatchObject({
            opening_left: "500.00",
            advance: "50.00",
        });
    });
    test("the same client_key twice, or at once, saves one payment", async () => {
        const { id } = await setup();
        const client_key = crypto.randomUUID();
        const first = await receive(id, 100, { client_key });
        const again = await receive(id, 100, { client_key });
        expect(again!.id).toBe(first!.id);
        const racing = crypto.randomUUID();
        const [x, y] = await Promise.all([
            receive(id, 100, { client_key: racing }),
            receive(id, 100, { client_key: racing }),
        ]);
        expect(x!.id).toBe(y!.id);
        expect(await groupsAddUp(id)).toBe(2);
    });
    test("race: a lump receipt and a payment on the sale itself never overpay it", async () => {
        for (let i = 0; i < 8; i++) {
            const id = await customer();
            const a = await sale(id, 300, 1);
            const [, direct] = await Promise.all([
                status(receive(id, 1000)),
                status(
                    PaymentService.create({
                        ref_type: "SALE",
                        ref_id: a,
                        amount: 300,
                        payment_date: at(20),
                        to_instrument_id: account,
                    }),
                ),
            ]);
            expect(await due("SALE", a)).toBe(0);
            await groupsAddUp(id);
            // Everything received is written somewhere: on the sale or held as advance.
            const written = await prisma.payment.aggregate({
                where: { OR: [{ ref_id: a }, { ref_id: id }] },
                _sum: { amount: true },
            });
            expect(Number(written._sum.amount)).toBe(1000 + (direct === "ok" ? 300 : 0));
        }
    });
});

describe("refund", () => {
    test("out of the advance, from the named account; not a paisa more", async () => {
        const id = await customer();
        await receive(id, 300);
        const before = await balance();
        const r = await refund(id, 100);
        expect(r!.direction).toBe("OUTGOING");
        expect(
            r!.payments.map((p) => [
                p.ref_type,
                p.direction,
                p.from_instrument_id,
                Number(p.amount),
            ]),
        ).toEqual([["CUSTOMER_ADVANCE", "OUTGOING", account, 100]]);
        expect((await balance()) - before).toBe(-100);
        expect((await CustomerPaymentService.dues(id)).advance).toBe("200.00");
        const over = await refund(id, 200.01).catch((e: Error & { status: number }) => e);
        expect([(over as { status: number }).status, (over as Error).message]).toEqual([
            400,
            expect.stringContaining("holds an advance of"),
        ]);
    });
});

describe("remove", () => {
    test("rows go, the audit log keeps it with the reason, dues come back", async () => {
        const { id, a, b } = await setup();
        const before = await balance();
        const p = await receive(id, 1000);
        await remove(id, p!.id);
        expect((await balance()) - before).toBe(0);
        expect(await prisma.payment.count({ where: { customer_payment_id: p!.id } })).toBe(0);
        expect(await CustomerPaymentService.dues(id)).toMatchObject({
            opening_left: "500.00",
            advance: "0.00",
        });
        expect([await due("SALE", a), await due("BIRD_SALE", b)]).toEqual([300, 400]);
        const log = await prisma.auditLog.findFirstOrThrow({
            where: { table_name: "CustomerPayment", record_id: p!.id, action: "DELETE" },
        });
        expect([log.action, log.note]).toEqual([
            "DELETE",
            expect.stringContaining("Entered twice"),
        ]);
    });
    test("refused while a refund of it stands; unknown is 404", async () => {
        const id = await customer();
        const p = await receive(id, 100);
        const r = await refund(id, 60);
        expect(await status(remove(id, p!.id))).toBe(409);
        expect(await status(remove(id, r!.id))).toBe("ok");
        expect(await status(remove(id, p!.id))).toBe("ok");
        expect(await status(remove(id, crypto.randomUUID()))).toBe(404);
    });
});

describe("old balance and balance", () => {
    test("never set below what's been received on it; audited", async () => {
        const id = await customer();
        const set = (amount: number) =>
            CustomerPaymentService.setOpening(
                id,
                openingSchema.parse({ opening_due: amount, opening_date: at(1, 10) }),
                profileId,
            );
        await set(500);
        await receive(id, 200);
        expect(await status(set(199.99))).toBe(409);
        expect(await status(set(200))).toBe("ok");
        expect(
            await prisma.auditLog.count({ where: { table_name: "Customers", record_id: id } }),
        ).toBe(2);
    });
    test("customerBalance is old balance left plus sales due, and the advance held", async () => {
        const { id } = await setup();
        await receive(id, 600);
        const bal = await customerBalance(prisma, id);
        expect([bal.owed.toFixed(2), bal.advance.toFixed(2)]).toEqual(["600.00", "0.00"]);
        await receive(id, 700);
        const after = await customerBalance(prisma, id);
        expect([after.owed.toFixed(2), after.advance.toFixed(2)]).toEqual(["0.00", "100.00"]);
        const all = await CustomerPaymentService.balances();
        expect(all.find((r) => r.customer_id === id)).toMatchObject({
            owed: "0.00",
            advance: "100.00",
        });
    });
});

describe("finance", () => {
    const asOf = async (to: Date) => {
        const c = (await FinanceService.summary({ from: at(1, 1), to })).current;
        return { receivables: c.receivables, advances: c.customer_advances, cash: c.cash };
    };
    const minus = (x: Awaited<ReturnType<typeof asOf>>, y: Awaited<ReturnType<typeof asOf>>) => ({
        receivables: x.receivables - y.receivables,
        advances: x.advances - y.advances,
        cash: x.cash - y.cash,
    });
    test("an old balance is a receivable; money received ahead of a sale is an advance until it", async () => {
        const [early, late] = [await asOf(at(8, 3)), await asOf(at(1, 12))];
        const id = await customer({ opening_due: 1000, opening_date: at(1, 3) });
        await makeSale(id, profileId, 500, at(10, 3));
        await CustomerPaymentService.receive(id, {
            ...receiveInput.parse({ amount: 1200, payment_date: at(5, 3), instrument_id: account }),
            recorded_by_id: profileId,
        });
        // 8 Mar: the old balance is paid; the 200 that later went on the sale was still an advance.
        expect(minus(await asOf(at(8, 3)), early)).toEqual({
            receivables: 0,
            advances: 200,
            cash: 1200,
        });
        expect(minus(await asOf(at(1, 12)), late)).toEqual({
            receivables: 300,
            advances: 0,
            cash: 1200,
        });
        await receive(id, 100, { split: [] });
        expect(minus(await asOf(at(1, 12)), late)).toEqual({
            receivables: 300,
            advances: 100,
            cash: 1300,
        });
        const top = (await FinanceService.owed(1000)).receivables.top.find((r) => r.id === id);
        expect(top?.due).toBe(300);
    });
});

describe("the payment list names the customer of a customer payment", () => {
    test("rows of one amount received carry its customer_payment_id and customer_id; others carry none", async () => {
        const id = await customer();
        await receive(id, 100, { split: [] });
        const { payments } = await PaymentService.getAll(
            listPaymentsQuerySchema.parse({ ref_type: "CUSTOMER_ADVANCE", ref_id: id }),
        );
        expect(payments).toHaveLength(1);
        expect(payments[0]).toMatchObject({ customer_id: id });
        expect(payments[0]!.customer_payment_id).toBeTruthy();

        const plain = await PaymentService.getAll(
            listPaymentsQuerySchema.parse({ ref_type: "SALE", limit: 5 }),
        );
        for (const p of plain.payments)
            if (!p.customer_payment_id) expect(p.customer_id).toBeNull();
    });
});

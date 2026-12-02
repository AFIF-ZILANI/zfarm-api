import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import prisma from "@lib/db";
import { customerBalance } from "@lib/sale-money";
import { CustomerPaymentService } from "./customer-payment.service";
import { CustomerStatementService } from "./customer-statement.service";
import { PaymentService } from "./payment.service";
import { getDayStartHour, setDayStartHour } from "@lib/farm-day";
import {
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

// 2012: a year no other customer fixture uses.
const at = (d: number, m = 11) => new Date(Date.UTC(2012, m - 1, d));
let profileId: string;
let account: string;
const customers: string[] = [];
const returned: string[] = [];
const customer = async (over = {}) => {
    const id = await makeCustomer(over);
    customers.push(id);
    return id;
};
const receive = (id: string, amount: number, date: Date, over: Record<string, unknown> = {}) =>
    CustomerPaymentService.receive(id, {
        ...receiveInput.parse({ amount, payment_date: date, instrument_id: account, ...over }),
        recorded_by_id: profileId,
    });
const statement = (id: string, q = {}) => CustomerStatementService.statement(id, q);

beforeAll(async () => {
    profileId = await makeProfile("Customer Statement");
    account = await makeAccount("Customer statement cash");
});
afterAll(async () => {
    await cleanReturnedSales(returned);
    await cleanCustomers({ customers, accounts: [account], profiles: [profileId] });
});
/** A 900 sale of the 3rd, paid in full, a bag (180) back on the 10th and the 180 refunded or kept as advance. */
const returnedSale = async (customer_id: string, how: "REFUND" | "ADVANCE") => {
    const id = await makeReturnedSale({
        actor: profileId,
        account,
        date: at(3),
        return_date: at(10),
        customer_id,
        how,
    });
    returned.push(id);
    return id;
};

describe("statement", () => {
    test("old balance, sale, payment: the range brings the earlier balance forward", async () => {
        const id = await customer({ opening_due: 500, opening_date: at(1, 10) });
        const s1 = await makeSale(id, profileId, 300, at(1));
        await receive(id, 600, at(10), { transaction_ref: "TX1" });
        const s = await statement(id, { from: "2012-11-01" });
        expect(s.brought_forward).toBe("500.00");
        expect(s.lines.map((l) => [l.kind, l.adds, l.paid, l.balance])).toEqual([
            ["SALE", "300.00", null, "800.00"],
            ["PAYMENT", null, "600.00", "200.00"],
        ]);
        expect(s.lines[0]).toMatchObject({ ref_type: "SALE", ref_id: s1 });
        expect(s.lines[1]).toMatchObject({
            account: "Customer statement cash",
            transaction_ref: "TX1",
            settled: [
                { label: "Old balance", amount: "500.00" },
                { label: "Sale of 2012-11-01", amount: "100.00" },
            ],
        });
        expect([s.closing, s.sold, s.received]).toEqual(["200.00", "300.00", "600.00"]);
        // The whole history: the old balance is a line of its own.
        const all = await statement(id);
        expect([all.brought_forward, all.lines.map((l) => l.kind)]).toEqual([
            "0.00",
            ["OPENING", "SALE", "PAYMENT"],
        ]);
    });

    test("a date range includes both ends", async () => {
        const id = await customer();
        await makeSale(id, profileId, 50, at(5));
        await makeSale(id, profileId, 70, at(10));
        await makeSale(id, profileId, 90, at(15));
        const s = await statement(id, { from: "2012-11-05", to: "2012-11-10" });
        expect([s.brought_forward, s.closing, s.lines.length]).toEqual(["0.00", "120.00", 2]);
        const late = await statement(id, { from: "2012-11-11" });
        expect([late.brought_forward, late.closing]).toEqual(["120.00", "210.00"]);
    });

    test("an ingested bird sale at 04:30 Dhaka is filed under the Dhaka day, not the UTC one", async () => {
        const hour = getDayStartHour();
        setDayStartHour(0);
        try {
            const id = await customer();
            // 2012-11-05T22:30Z is 04:30 on 11-06 in Dhaka.
            const instant = new Date("2012-11-05T22:30:00Z");
            const b = await makeBirdSale(id, profileId, 400, instant);
            await PaymentService.create({
                ref_type: "BIRD_SALE",
                ref_id: b,
                amount: 150,
                payment_date: new Date("2012-11-05T22:45:00Z"),
                to_instrument_id: account,
            });
            const s = await statement(id, { from: "2012-11-06" });
            expect(s.brought_forward).toBe("0.00");
            expect(s.lines.map((l) => [l.kind, l.date.toISOString().slice(0, 10)])).toEqual([
                ["BIRD_SALE", "2012-11-06"],
                ["PAYMENT", "2012-11-06"],
            ]);
            expect(s.lines[1]!.settled[0]!.label).toBe("Bird sale of 2012-11-06");
            expect((await statement(id, { to: "2012-11-05" })).lines).toEqual([]);
        } finally {
            setDayStartHour(hour);
        }
    });

    test("a legacy sale that stored what was paid shows it as a credit, and balances", async () => {
        const id = await customer();
        const sale = await prisma.sale.create({
            data: {
                customer_id: id,
                sale_date: at(3),
                total: 200,
                paid_amount: 80,
                due_amount: 120,
                recorded_by_id: profileId,
            },
        });
        const s = await statement(id);
        expect(s.lines.map((l) => [l.kind, l.label, l.adds, l.paid, l.balance])).toEqual([
            ["SALE", "Sale", "200.00", null, "200.00"],
            ["PAYMENT", "Paid when recorded", null, "80.00", "120.00"],
        ]);
        expect(s.lines[1]).toMatchObject({ ref_type: "SALE", ref_id: sale.id });
        expect(s.closing).toBe("120.00");
    });

    test("a payment made on the sale itself is its own line, not a customer payment", async () => {
        const id = await customer();
        const sale = await makeSale(id, profileId, 300, at(1));
        await PaymentService.create({
            ref_type: "SALE",
            ref_id: sale,
            amount: 100,
            payment_date: at(2),
            to_instrument_id: account,
            note: "hand cash",
        });
        const line = (await statement(id)).lines[1]!;
        expect(line).toMatchObject({
            kind: "PAYMENT",
            paid: "100.00",
            note: "hand cash",
            account: "Customer statement cash",
            customer_payment_id: null,
            ref_id: sale,
            settled: [{ label: "Sale of 2012-11-01", amount: "100.00" }],
        });
    });

    test("an advance shows a negative balance; giving it back adds to it; same-day order", async () => {
        const id = await customer({ opening_due: 10, opening_date: at(5) });
        await receive(id, 100, at(5));
        await CustomerPaymentService.refund(id, {
            ...refundSchema.parse({ amount: 40, payment_date: at(6), instrument_id: account }),
            recorded_by_id: profileId,
        });
        await makeSale(id, profileId, 5, new Date(at(5).getTime() + 3600_000));
        const s = await statement(id);
        expect(s.lines.map((l) => [l.kind, l.adds, l.paid, l.balance])).toEqual([
            ["OPENING", "10.00", null, "10.00"],
            ["SALE", "5.00", null, "15.00"],
            ["PAYMENT", null, "100.00", "-85.00"],
            ["ADVANCE_REFUND", "40.00", null, "-45.00"],
        ]);
        expect(s.lines[2]!.settled).toEqual([
            { label: "Old balance", amount: "10.00" },
            { label: "Advance", amount: "90.00" },
        ]);
        expect(s.lines[3]).toMatchObject({ account: "Customer statement cash", settled: [] });
    });

    test("nothing yet, and an unknown customer", async () => {
        const s = await statement(await customer());
        expect([s.lines, s.closing]).toEqual([[], "0.00"]);
        await expect(statement(crypto.randomUUID())).rejects.toThrow(/not found/i);
    });

    test("closing is what the customer owes less the advance, for a mixed history", async () => {
        const id = await customer({ opening_due: 500, opening_date: at(1, 10) });
        const a = await makeSale(id, profileId, 300, at(1));
        await PaymentService.create({
            ref_type: "SALE",
            ref_id: a,
            amount: 100,
            payment_date: at(2),
            to_instrument_id: account,
        });
        // Bird sale 400 less a discount of 50.
        const b = await makeBirdSale(id, profileId, 400, at(5));
        await prisma.birdSale.update({
            where: { id: b },
            data: { discount_amount: 50, due_amount: 350 },
        });
        // A legacy sale that stored 80 paid.
        await prisma.sale.create({
            data: {
                customer_id: id,
                sale_date: at(6),
                total: 200,
                paid_amount: 80,
                due_amount: 120,
                recorded_by_id: profileId,
            },
        });
        // Received 1500: every due, with an advance of 330 left over.
        await receive(id, 1500, at(10));
        const d = await makeSale(id, profileId, 150, at(12));
        await CustomerPaymentService.useAdvance(
            id,
            useAdvanceSchema.parse({ ref_type: "SALE", ref_id: d, amount: 100 }),
            profileId,
        );
        await CustomerPaymentService.refund(id, {
            ...refundSchema.parse({ amount: 30, payment_date: at(15), instrument_id: account }),
            recorded_by_id: profileId,
        });

        const s = await statement(id);
        expect(s.lines.map((l) => l.kind)).toEqual([
            "OPENING",
            "SALE",
            "PAYMENT",
            "BIRD_SALE",
            "SALE",
            "PAYMENT",
            "PAYMENT",
            "SALE",
            "ADVANCE_REFUND",
        ]);
        expect(s.lines.find((l) => l.kind === "BIRD_SALE")!.adds).toBe("350.00");
        const { owed, advance } = await customerBalance(prisma, id);
        expect([owed.toFixed(2), advance.toFixed(2)]).toEqual(["50.00", "200.00"]);
        expect(s.closing).toBe(owed.minus(advance).toFixed(2));
        expect(s.closing).toBe("-150.00");
        // And the last line's running balance is the closing one.
        expect(s.lines.at(-1)!.balance).toBe(s.closing);
    });

    test("a return is a credit and the money given back a debit, so a refunded return nets to nothing", async () => {
        const id = await customer();
        const sale = await returnedSale(id, "REFUND");
        const s = await statement(id);
        expect(s.lines.map((l) => [l.kind, l.label, l.adds, l.paid, l.balance])).toEqual([
            ["SALE", "Sale", "900.00", null, "900.00"],
            ["PAYMENT", "Received", null, "900.00", "0.00"],
            ["RETURN", "Return", null, "180.00", "-180.00"],
            ["SALE_REFUND", "Money given back", "180.00", null, "0.00"],
        ]);
        expect(s.lines[2]).toMatchObject({
            ref_type: "SALE",
            ref_id: sale,
            note: "Came back",
            customer_payment_id: null,
        });
        expect(s.lines[2]!.date.toISOString().slice(0, 10)).toBe("2012-11-10");
        expect(s.lines[3]).toMatchObject({
            ref_type: "SALE",
            ref_id: sale,
            account: "Customer statement cash",
            customer_payment_id: null,
        });
        // Only money received counts as received; only sales as sold.
        expect([s.closing, s.sold, s.received]).toEqual(["0.00", "900.00", "900.00"]);
        const { owed, advance } = await customerBalance(prisma, id);
        expect([owed.toFixed(2), advance.toFixed(2)]).toEqual(["0.00", "0.00"]);
    });

    test("one return refunded, one kept as advance: the statement still closes at owed less advance", async () => {
        const id = await customer();
        await returnedSale(id, "REFUND");
        await returnedSale(id, "ADVANCE");
        // A third sale, unpaid, with nothing yet returned, so something is still owed.
        await makeSale(id, profileId, 250, at(12));
        const s = await statement(id);
        // The 10th: both returns credit, both refunds go out, and the 180 kept as advance is booked last.
        expect(s.lines.map((l) => [l.kind, l.balance])).toEqual([
            ["SALE", "900.00"],
            ["SALE", "1800.00"],
            ["PAYMENT", "900.00"],
            ["PAYMENT", "0.00"],
            ["RETURN", "-180.00"],
            ["RETURN", "-360.00"],
            ["SALE_REFUND", "-180.00"],
            ["SALE_REFUND", "0.00"],
            ["PAYMENT", "-180.00"],
            ["SALE", "70.00"],
        ]);
        expect(s.lines[8]!.settled).toEqual([{ label: "Advance", amount: "180.00" }]);
        // The advance is money already received, booked again: only the two 900 receipts are received.
        expect([s.sold, s.received]).toEqual(["2050.00", "1800.00"]);
        const { owed, advance } = await customerBalance(prisma, id);
        expect([owed.toFixed(2), advance.toFixed(2)]).toEqual(["250.00", "180.00"]);
        expect(s.closing).toBe(owed.minus(advance).toFixed(2));
        expect(s.closing).toBe("70.00");
        expect(s.lines.at(-1)!.balance).toBe(s.closing);
    });
});

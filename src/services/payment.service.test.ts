import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import prisma from "@lib/db";
import { PaymentService } from "./payment.service";
import { PaymentInstrumentService } from "./payment-instrument.service";
import { AppError } from "@lib/app-error";
import { houseNumber, purgeAuditLog, sharedWarehouseId } from "@lib/test-fixtures";
import { cleanReturnedSales, makeReturnedSale } from "@lib/returned-sale-fixture";

let fromInstrumentId: string;
let toInstrumentId: string;
let profileId: string;
let houseId: string;
let batchId: string;
// PaymentService.create validates that the ref actually exists and that the
// amount fits inside its outstanding balance, so every test here needs a real
// record to pay against -- a random ref_id is now a 404, not a payable target.
let saleId: string;
let purchaseId: string;
let birdSaleId: string;
const createdPaymentIds: string[] = [];
const createdInstrumentIds: string[] = [];
const createdSaleIds: string[] = [];
const returnedSaleIds: string[] = [];

describe("PaymentService", () => {
    beforeAll(async () => {
        const from = await PaymentInstrumentService.create({
            type: "CASH",
            label: "Customer Cash",
        });
        const to = await PaymentInstrumentService.create({
            type: "BANK_TRANSFER",
            label: "Farm Bank",
        });
        fromInstrumentId = from.id;
        toInstrumentId = to.id;
        createdInstrumentIds.push(from.id, to.id);

        const profile = await prisma.profiles.create({
            data: {
                name: "Payment Recorder",
                mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                role: "ADMIN",
            },
        });
        profileId = profile.id;

        // Rows are created directly rather than through their services: these
        // are payment targets, not subjects under test, and a bare row carries
        // every field the outstanding-balance lookup reads.
        // Dated far outside every analytics window: these exist only to be paid
        // against, and a shared dev database means a fixture inside the last 30
        // days would skew other suites' revenue and price aggregates.
        const longAgo = new Date(Date.now() - 400 * 86_400_000);
        const sale = await prisma.sale.create({
            data: {
                sale_date: longAgo,
                total: 100000,
                paid_amount: 0,
                due_amount: 100000,
                recorded_by_id: profileId,
            },
        });
        saleId = sale.id;
        createdSaleIds.push(sale.id);

        const purchase = await prisma.purchase.create({
            data: {
                warehouse_id: await sharedWarehouseId(),
                purchase_date: longAgo,
                total_amount: 100000,
                paid_amount: 0,
                due_amount: 100000,
                recorded_by_id: profileId,
            },
        });
        purchaseId = purchase.id;

        const house = await prisma.houses.create({
            data: { name: "Payment House", type: "BROODER", number: houseNumber() },
        });
        houseId = house.id;
        const batch = await prisma.batches.create({
            data: {
                batch_code: `PAYMENT-${crypto.randomUUID()}`,
                breed: "CLASSIC",
                expected_selling_date: new Date(Date.now() + 30 * 86_400_000),
                initial_chick_count: 1000,
            },
        });
        batchId = batch.id;
        const birdSale = await prisma.birdSale.create({
            data: {
                batch_id: batchId,
                sale_date: longAgo,
                grade: "HIGH",
                birds_count: 100,
                dholta_in_g: 0,
                total_katha: 10,
                total_weight: 200,
                net_weight: 200,
                price_per_kg: 500,
                total_amount: 100000,
                paid_amount: 0,
                due_amount: 100000,
                recorded_by_id: profileId,
            },
        });
        birdSaleId = birdSale.id;
    });

    afterAll(async () => {
        await cleanReturnedSales(returnedSaleIds);
        // Delete by instrument, not by tracked id: a test that creates a payment
        // it didn't expect to succeed would otherwise leave an untracked row that
        // blocks the instrument delete and aborts the rest of this teardown,
        // leaking fixtures into the shared dev database.
        await prisma.payment.deleteMany({
            where: {
                OR: [
                    { id: { in: createdPaymentIds } },
                    { from_instrument_id: { in: createdInstrumentIds } },
                    { to_instrument_id: { in: createdInstrumentIds } },
                ],
            },
        });
        await prisma.paymentInstrument.deleteMany({ where: { id: { in: createdInstrumentIds } } });
        await prisma.birdSale.deleteMany({ where: { id: birdSaleId } });
        await prisma.weightRecords.deleteMany({ where: { batch_id: batchId } }); // the Day-1 start weight
        await prisma.batches.deleteMany({ where: { id: batchId } });
        await prisma.houses.deleteMany({ where: { id: houseId } });
        await prisma.purchase.deleteMany({ where: { id: purchaseId } });
        await prisma.sale.deleteMany({ where: { id: { in: createdSaleIds } } });
        await purgeAuditLog({ where: { changed_by_id: profileId } });
        await prisma.profiles.deleteMany({ where: { id: profileId } });
    });

    test("create then getById round-trips", async () => {
        const payment = await PaymentService.create({
            amount: 5000,
            payment_date: new Date(),
            ref_type: "SALE",
            ref_id: saleId,
            to_instrument_id: toInstrumentId,
        });
        createdPaymentIds.push(payment!.id);

        const found = await PaymentService.getById(payment!.id);
        expect(found.amount.toNumber()).toBe(5000);
        expect(found.direction).toBe("INCOMING");
    });

    // A real ref with room in its balance, so the request reaches the instrument
    // FK -- which is the thing under test here.
    test("create with a nonexistent account throws bad-request, not a raw 500", async () => {
        await expect(
            PaymentService.create({
                amount: 100,
                payment_date: new Date(),
                ref_type: "SALE",
                ref_id: saleId,
                to_instrument_id: "00000000-0000-0000-0000-000000000000",
            }),
        ).rejects.toMatchObject({ status: 400 });
    });

    test("a payment names one farm account, on the side the money moved", async () => {
        const wrong = (body: Partial<Parameters<typeof PaymentService.create>[0]>) =>
            PaymentService.create({
                amount: 1,
                payment_date: new Date(),
                ref_type: "SALE",
                ref_id: saleId,
                ...body,
            });
        // money in: only where it landed
        await expect(wrong({ from_instrument_id: fromInstrumentId })).rejects.toMatchObject({
            status: 400,
        });
        await expect(
            wrong({ to_instrument_id: toInstrumentId, from_instrument_id: fromInstrumentId }),
        ).rejects.toMatchObject({ status: 400 });
        // money out: only where it left from
        await expect(
            wrong({ ref_type: "PURCHASE", ref_id: purchaseId, to_instrument_id: toInstrumentId }),
        ).rejects.toMatchObject({ status: 400 });
    });

    test("create refuses an inactive account", async () => {
        const dead = await PaymentInstrumentService.create({
            type: "CASH",
            label: "Dormant Cash",
        });
        createdInstrumentIds.push(dead.id);
        await prisma.paymentInstrument.update({
            where: { id: dead.id },
            data: { is_active: false },
        });
        await expect(
            PaymentService.create({
                amount: 1,
                payment_date: new Date(),
                ref_type: "PURCHASE",
                ref_id: purchaseId,
                from_instrument_id: dead.id,
            }),
        ).rejects.toBeInstanceOf(AppError);
    });

    test("getById on unknown id throws not-found", async () => {
        await expect(
            PaymentService.getById("00000000-0000-0000-0000-000000000000"),
        ).rejects.toBeInstanceOf(AppError);
    });

    test("getTotalPaidForRef sums multiple payments against the same ref", async () => {
        const refId = purchaseId;
        const p1 = await PaymentService.create({
            amount: 300,
            payment_date: new Date(),
            ref_type: "PURCHASE",
            ref_id: refId,
            from_instrument_id: fromInstrumentId,
        });
        const p2 = await PaymentService.create({
            amount: 200,
            payment_date: new Date(),
            ref_type: "PURCHASE",
            ref_id: refId,
            from_instrument_id: fromInstrumentId,
        });
        createdPaymentIds.push(p1!.id, p2!.id);

        const result = await PaymentService.getTotalPaidForRef("PURCHASE", refId);
        expect(result.total_paid.toNumber()).toBe(500);
    });

    test("instrument balance reflects incoming minus outgoing", async () => {
        const refId = birdSaleId;
        const payment = await PaymentService.create({
            amount: 1000,
            payment_date: new Date(),
            ref_type: "BIRD_SALE",
            ref_id: refId,
            to_instrument_id: toInstrumentId,
        });
        createdPaymentIds.push(payment!.id);

        const balance = await PaymentInstrumentService.getBalance(toInstrumentId);
        expect(balance.incoming.toNumber()).toBeGreaterThanOrEqual(1000);
        expect(balance.balance.toNumber()).toBeGreaterThanOrEqual(1000);
    });
    async function makeSale(due: number) {
        // Dated far outside every analytics window: these exist only to be paid
        // against, and a shared dev database means a fixture inside the last 30
        // days would skew other suites' revenue and price aggregates.
        const longAgo = new Date(Date.now() - 400 * 86_400_000);
        const sale = await prisma.sale.create({
            data: {
                sale_date: longAgo,
                total: due,
                paid_amount: 0,
                due_amount: due,
                recorded_by_id: profileId,
            },
        });
        createdSaleIds.push(sale.id);
        return sale.id;
    }

    test("rejects a payment larger than the outstanding balance", async () => {
        const id = await makeSale(100);

        await expect(
            PaymentService.create({
                amount: 150,
                payment_date: new Date(),
                ref_type: "SALE",
                ref_id: id,
                to_instrument_id: toInstrumentId,
            }),
        ).rejects.toThrow(/still due on this|Nothing is left to pay/);
    });

    test("allows partial payments up to the outstanding balance, then rejects the overflow", async () => {
        const id = await makeSale(100);

        const first = await PaymentService.create({
            amount: 60,
            payment_date: new Date(),
            ref_type: "SALE",
            ref_id: id,
            to_instrument_id: toInstrumentId,
        });
        createdPaymentIds.push(first!.id);

        expect((await PaymentService.outstandingForRef("SALE", id)).toString()).toBe("40");

        const second = await PaymentService.create({
            amount: 40,
            payment_date: new Date(),
            ref_type: "SALE",
            ref_id: id,
            to_instrument_id: toInstrumentId,
        });
        createdPaymentIds.push(second!.id);

        expect((await PaymentService.outstandingForRef("SALE", id)).toString()).toBe("0");

        await expect(
            PaymentService.create({
                amount: 1,
                payment_date: new Date(),
                ref_type: "SALE",
                ref_id: id,
                to_instrument_id: toInstrumentId,
            }),
        ).rejects.toThrow(/still due on this|Nothing is left to pay/);
    });

    test("ten concurrent payments against a balance that fits six: exactly six land", async () => {
        const id = await makeSale(100);
        const pay = () =>
            PaymentService.create({
                amount: 15,
                payment_date: new Date(),
                ref_type: "SALE",
                ref_id: id,
                to_instrument_id: toInstrumentId,
            });

        const results = await Promise.allSettled(Array.from({ length: 10 }, pay));
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(6);
        expect((await PaymentService.outstandingForRef("SALE", id)).toString()).toBe("10");
    });

    test("rejects a payment against a ref_id that does not exist", async () => {
        await expect(
            PaymentService.create({
                amount: 10,
                payment_date: new Date(),
                ref_type: "SALE",
                ref_id: crypto.randomUUID(),
                to_instrument_id: toInstrumentId,
            }),
        ).rejects.toThrow("Sale not found");
    });
    test("paidByRef sums every payment per ref, beyond one page of results", async () => {
        const id = await makeSale(30);

        for (const amount of [10, 10, 10]) {
            const payment = await PaymentService.create({
                amount,
                payment_date: new Date(),
                ref_type: "SALE",
                ref_id: id,
                to_instrument_id: toInstrumentId,
            });
            createdPaymentIds.push(payment!.id);
        }

        const rows = await PaymentService.paidByRef("SALE");
        expect(rows.find((r) => r.ref_id === id)?.total_paid).toBe("30");
    });

    test("a sale paid 900 with 180 returned and refunded: paid reads 720, nothing more can be paid on it", async () => {
        const id = await makeReturnedSale({
            actor: profileId,
            account: toInstrumentId,
            date: new Date(Date.now() - 400 * 86_400_000),
        });
        returnedSaleIds.push(id);

        expect(
            (await PaymentService.paidByRef("SALE")).find((r) => r.ref_id === id)?.total_paid,
        ).toBe("720");
        const { total_paid } = await PaymentService.getTotalPaidForRef("SALE", id);
        expect(total_paid.toFixed(2)).toBe("720.00");
        expect((await PaymentService.outstandingForRef("SALE", id)).toFixed(2)).toBe("0.00");
        await expect(
            PaymentService.create({
                amount: 1,
                payment_date: new Date(),
                ref_type: "SALE",
                ref_id: id,
                to_instrument_id: toInstrumentId,
            }),
        ).rejects.toMatchObject({ status: 400 });
    });

    describe("client_key", () => {
        const payOn = (ref_id: string, amount: number, client_key?: string) =>
            PaymentService.create({
                amount,
                payment_date: new Date(),
                ref_type: "SALE",
                ref_id,
                to_instrument_id: toInstrumentId,
                ...(client_key !== undefined && { client_key }),
            });

        test("same client_key twice saves one payment", async () => {
            const id = await makeSale(100);
            const key = crypto.randomUUID();
            const a = await payOn(id, 40, key);
            createdPaymentIds.push(a!.id);
            const b = await payOn(id, 40, key);
            expect(b!.id).toBe(a!.id);
            expect(await prisma.payment.count({ where: { client_key: key } })).toBe(1);
            expect((await PaymentService.outstandingForRef("SALE", id)).toString()).toBe("60");
        });

        test("two concurrent sends with one key save once, even when the payment settles the bill", async () => {
            const id = await makeSale(100);
            const key = crypto.randomUUID();
            const [a, b] = await Promise.all([payOn(id, 100, key), payOn(id, 100, key)]);
            createdPaymentIds.push(a!.id);
            expect(a!.id).toBe(b!.id);
            expect(await prisma.payment.count({ where: { client_key: key } })).toBe(1);
            expect((await PaymentService.outstandingForRef("SALE", id)).toString()).toBe("0");
        });

        test("no client_key still saves every time", async () => {
            const id = await makeSale(100);
            const a = await payOn(id, 10);
            const b = await payOn(id, 10);
            createdPaymentIds.push(a!.id, b!.id);
            expect(b!.id).not.toBe(a!.id);
        });
    });
});

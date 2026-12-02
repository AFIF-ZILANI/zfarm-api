import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import prisma from "@lib/db";
import { saleMoney, birdSaleMoney } from "./sale-money";
import { sharedInstrumentId, purgeAuditLog } from "@lib/test-fixtures";

let profileId: string;
let batchId: string;
const saleIds: string[] = [];
const birdSaleIds: string[] = [];

/** A sale stored the way SaleService.create stores it: nothing paid on the row, due = the total. A legacy row
 * (from before paid-at-create) can carry a stored paid_amount, with due_amount already net of it. */
async function sale(total: number, stored_paid = 0) {
    const row = await prisma.sale.create({
        data: {
            sale_date: new Date(),
            total,
            paid_amount: stored_paid,
            due_amount: total - stored_paid,
            recorded_by_id: profileId,
        },
    });
    saleIds.push(row.id);
    return row.id;
}

async function birdSale(total: number, stored_paid = 0) {
    const row = await prisma.birdSale.create({
        data: {
            batch_id: batchId,
            sale_date: new Date(),
            grade: "HIGH",
            birds_count: 1,
            dholta_in_g: 0,
            total_katha: 1,
            total_weight: 1,
            net_weight: 1,
            price_per_kg: total,
            total_amount: total,
            paid_amount: stored_paid,
            due_amount: total - stored_paid,
            recorded_by_id: profileId,
        },
    });
    birdSaleIds.push(row.id);
    return row.id;
}

async function pay(sale_id: string, amount: number, ref_type: "SALE" | "BIRD_SALE" = "SALE") {
    await prisma.payment.create({
        data: {
            amount,
            payment_date: new Date(),
            direction: "INCOMING",
            ref_type,
            ref_id: sale_id,
            to_instrument_id: await sharedInstrumentId(),
            handled_by_id: profileId,
        },
    });
}

describe("saleMoney", () => {
    beforeAll(async () => {
        const profile = await prisma.profiles.create({
            data: {
                name: "SaleMoney Recorder",
                mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                role: "ADMIN",
            },
        });
        profileId = profile.id;
        batchId = (
            await prisma.batches.create({
                data: {
                    batch_code: `SM-${crypto.randomUUID()}`,
                    breed: "CLASSIC",
                    expected_selling_date: new Date(Date.now() + 30 * 86400_000),
                    initial_chick_count: 10,
                },
            })
        ).id;
    });

    afterAll(async () => {
        await prisma.payment.deleteMany({
            where: { ref_id: { in: [...saleIds, ...birdSaleIds] } },
        });
        await prisma.sale.deleteMany({ where: { id: { in: saleIds } } });
        await prisma.birdSale.deleteMany({ where: { id: { in: birdSaleIds } } });
        await prisma.batches.delete({ where: { id: batchId } });
        await purgeAuditLog({ where: { changed_by_id: profileId } });
        await prisma.profiles.delete({ where: { id: profileId } });
    });

    test("paid is every payment on the sale and due is what is left of the stored due", async () => {
        const full = await sale(1000);
        await pay(full, 300); // at create
        await pay(full, 200); // later
        const untouched = await sale(250);
        const settled = await sale(400);
        await pay(settled, 400);

        const money = await saleMoney(prisma, [full, untouched, settled]);

        expect(money.size).toBe(3);
        const show = (id: string) => ({
            paid: money.get(id)!.paid.toFixed(2),
            due: money.get(id)!.due.toFixed(2),
        });
        expect(show(full)).toEqual({ paid: "500.00", due: "500.00" });
        expect(show(untouched)).toEqual({ paid: "0.00", due: "250.00" });
        expect(show(settled)).toEqual({ paid: "400.00", due: "0.00" });
    });

    test("a legacy row's stored paid_amount counts as paid, on top of its payments", async () => {
        const legacy = await sale(1000, 200);
        await pay(legacy, 300);

        const money = await saleMoney(prisma, [legacy]);

        expect({
            paid: money.get(legacy)!.paid.toFixed(2),
            due: money.get(legacy)!.due.toFixed(2),
        }).toEqual({ paid: "500.00", due: "500.00" });
    });

    test("birdSaleMoney: payments and a legacy stored paid_amount, per bird sale", async () => {
        const fresh = await birdSale(1000);
        await pay(fresh, 300, "BIRD_SALE");
        await pay(fresh, 200, "BIRD_SALE");
        const legacy = await birdSale(1000, 200);
        await pay(legacy, 300, "BIRD_SALE");
        const untouched = await birdSale(250);

        const money = await birdSaleMoney(prisma, [fresh, legacy, untouched]);

        expect(money.size).toBe(3);
        const show = (id: string) => ({
            paid: money.get(id)!.paid.toFixed(2),
            due: money.get(id)!.due.toFixed(2),
        });
        expect(show(fresh)).toEqual({ paid: "500.00", due: "500.00" });
        expect(show(legacy)).toEqual({ paid: "500.00", due: "500.00" });
        expect(show(untouched)).toEqual({ paid: "0.00", due: "250.00" });
    });

    test("no ids is an empty map", async () => {
        expect((await saleMoney(prisma, [])).size).toBe(0);
    });
});

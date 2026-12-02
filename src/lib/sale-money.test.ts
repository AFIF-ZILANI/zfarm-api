import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import prisma from "@lib/db";
import { saleMoney } from "./sale-money";
import { sharedInstrumentId, purgeAuditLog } from "@lib/test-fixtures";

let profileId: string;
const saleIds: string[] = [];

/** A sale stored the way SaleService.create stores it: nothing paid on the row, due = the total. */
async function sale(total: number) {
    const row = await prisma.sale.create({
        data: {
            sale_date: new Date(),
            total,
            paid_amount: 0,
            due_amount: total,
            recorded_by_id: profileId,
        },
    });
    saleIds.push(row.id);
    return row.id;
}

async function pay(sale_id: string, amount: number) {
    await prisma.payment.create({
        data: {
            amount,
            payment_date: new Date(),
            direction: "INCOMING",
            ref_type: "SALE",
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
    });

    afterAll(async () => {
        await prisma.payment.deleteMany({ where: { ref_id: { in: saleIds } } });
        await prisma.sale.deleteMany({ where: { id: { in: saleIds } } });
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

    test("no ids is an empty map", async () => {
        expect((await saleMoney(prisma, [])).size).toBe(0);
    });
});

import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import prisma from "@lib/db";
import { stockLineCost, bottleCost } from "./sale-cost";
import { Prisma } from "../../prisma/generated/prisma/client";
import { sharedWarehouseId, purgeAuditLog } from "@lib/test-fixtures";

let profileId: string;
let bagItem: string;
let neverBought: string;
let bottleItem: string;
let units: string[];
const purchaseIds: string[] = [];

/** A purchase of one line, with `charge` of transport booked against it. */
async function bought(item_id: string, quantity: number, total: number, charge: number) {
    const purchase = await prisma.purchase.create({
        data: {
            warehouse_id: await sharedWarehouseId(),
            purchase_date: new Date(),
            total_amount: total,
            paid_amount: 0,
            due_amount: total,
            recorded_by_id: profileId,
        },
    });
    purchaseIds.push(purchase.id);
    const lot = await prisma.purchaseItem.create({
        data: {
            purchase_id: purchase.id,
            item_id,
            quantity,
            unit: "BAG",
            base_quantity: quantity,
            unit_price: total / quantity,
            total_price: total,
        },
    });
    await prisma.expense.create({
        data: {
            purchase_id: purchase.id,
            category: "TRANSPORT",
            cost_type: "STOCK",
            amount: charge,
            date: new Date(),
            recorded_by_id: profileId,
        },
    });
    return lot;
}

describe("sale cost", () => {
    beforeAll(async () => {
        profileId = (
            await prisma.profiles.create({
                data: {
                    name: "Sale Cost Recorder",
                    mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                    role: "ADMIN",
                },
            })
        ).id;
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
        bagItem = await item("Cost Bag");
        neverBought = await item("Cost Never");
        bottleItem = await item("Cost Bottle", { is_unit_tracked: true });
        await bought(bagItem, 10, 1000, 100);
        const lot = await bought(bottleItem, 4, 400, 40);
        units = Array.from({ length: 4 }, () => crypto.randomUUID());
        await prisma.stockUnit.createMany({
            data: units.map((id) => ({ id, purchase_item_id: lot.id, status: "BOUND" as const })),
        });
    });

    afterAll(async () => {
        await prisma.stockUnit.deleteMany({ where: { id: { in: units } } });
        await prisma.expense.deleteMany({ where: { purchase_id: { in: purchaseIds } } });
        await prisma.purchaseItem.deleteMany({ where: { purchase_id: { in: purchaseIds } } });
        await prisma.purchase.deleteMany({ where: { id: { in: purchaseIds } } });
        await prisma.item.deleteMany({ where: { id: { in: [bagItem, neverBought, bottleItem] } } });
        await purgeAuditLog({ where: { changed_by_id: profileId } });
        await prisma.profiles.delete({ where: { id: profileId } });
    });

    test("stock line cost is quantity x landed average", async () => {
        // 10 BAG for 1000 plus a 100 charge = 110 a bag.
        const cost = await stockLineCost(bagItem, new Prisma.Decimal(2));
        expect(cost?.toFixed(2)).toBe("220.00");
    });

    test("an item never bought has no cost", async () => {
        expect(await stockLineCost(neverBought, new Prisma.Decimal(2))).toBeNull();
    });

    test("a bottle costs its lot's landed total split over the lot's bottles", async () => {
        // 400 + 40 charge over 4 bottles.
        const cost = await prisma.$transaction((tx) => bottleCost(tx, units[0]!));
        expect(cost.toFixed(2)).toBe("110.00");
    });
});

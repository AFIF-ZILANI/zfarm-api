import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import prisma from "@lib/db";
import { lastPrices } from "./last-price";

describe("lastPrices", () => {
    let actor: string;
    let sold: string;
    let cancelledNewest: string;
    let never: string;
    const itemIds: string[] = [];
    const saleIds: string[] = [];

    const newItem = async (name: string) => {
        const item = await prisma.item.create({
            data: {
                name: `${name} ${crypto.randomUUID()}`,
                normalized_key: `${name.toLowerCase()} ${crypto.randomUUID()}`,
                category: "OTHER",
                unit: "KG",
            },
        });
        itemIds.push(item.id);
        return item.id;
    };
    const saleOf = async (
        item_id: string,
        sale_date: string,
        unit_price: number,
        status: "ACTIVE" | "CANCELLED" = "ACTIVE",
    ) => {
        const sale = await prisma.sale.create({
            data: {
                kind: "STOCK",
                sale_date: new Date(sale_date),
                total: unit_price,
                paid_amount: 0,
                due_amount: unit_price,
                recorded_by_id: actor,
                status,
                items: {
                    create: [{ item_id, quantity: 1, unit: "KG", unit_price, total_price: unit_price }],
                },
            },
        });
        saleIds.push(sale.id);
    };

    beforeAll(async () => {
        actor = (
            await prisma.profiles.create({
                data: {
                    name: "Last Price Seller",
                    mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                    role: "ADMIN",
                },
            })
        ).id;
        sold = await newItem("Sold twice");
        cancelledNewest = await newItem("Cancelled newest");
        never = await newItem("Never sold");
        await saleOf(sold, "2026-11-01", 80);
        await saleOf(sold, "2026-11-20", 90);
        await saleOf(cancelledNewest, "2026-11-01", 70);
        await saleOf(cancelledNewest, "2026-11-25", 999, "CANCELLED");
    });

    afterAll(async () => {
        await prisma.saleItem.deleteMany({ where: { sale_id: { in: saleIds } } });
        await prisma.sale.deleteMany({ where: { id: { in: saleIds } } });
        await prisma.item.deleteMany({ where: { id: { in: itemIds } } });
        await prisma.profiles.delete({ where: { id: actor } });
    });

    test("the newest sale's price wins", async () => {
        const got = (await lastPrices([sold])).get(sold);
        expect(got?.unit_price.toString()).toBe("90");
        expect(got?.unit).toBe("KG");
    });

    test("a cancelled sale's price is ignored", async () => {
        const got = (await lastPrices([cancelledNewest])).get(cancelledNewest);
        expect(got?.unit_price.toString()).toBe("70");
    });

    test("an item never sold is absent, and no ids means an empty map", async () => {
        const got = await lastPrices([sold, never]);
        expect(got.has(never)).toBe(false);
        expect((await lastPrices([])).size).toBe(0);
    });
});

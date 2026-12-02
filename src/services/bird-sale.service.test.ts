import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import prisma from "@lib/db";
import { BatchService } from "./batch.service";
import { BirdSaleService } from "./bird-sale.service";
import { PaymentService } from "./payment.service";
import { createBirdSaleSchema } from "@validators/bird-sale.validator";
import { houseNumber, sharedInstrumentId, purgeAuditLog } from "@lib/test-fixtures";

let houseId: string;
let profileId: string;
const createdBatchIds: string[] = [];
const createdSaleIds: string[] = [];

const batchCode = () => `BS-${crypto.randomUUID()}`;

async function newRunningBatch(count: number) {
    const batch = await BatchService.create({
        batch_code: batchCode(),
        breed: "CLASSIC",
        expected_selling_date: new Date(Date.now() + 30 * 86400_000),
        initial_chick_count: count,
        init_chicks_avg_wt: 40,
        house_id: houseId,
        recorded_by_id: profileId,
    });
    createdBatchIds.push(batch!.id);
    return batch!;
}

describe("BirdSaleService", () => {
    beforeAll(async () => {
        const house = await prisma.houses.create({
            data: { name: "BirdSale House", type: "GROWER", number: houseNumber() },
        });
        houseId = house.id;
        const profile = await prisma.profiles.create({
            data: {
                name: "BirdSale Recorder",
                mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                role: "ADMIN",
            },
        });
        profileId = profile.id;
    });

    afterAll(async () => {
        const labour = await prisma.expense.findMany({
            where: { batch_id: { in: createdBatchIds } },
            select: { id: true },
        });
        await prisma.payment.deleteMany({
            where: { ref_id: { in: [...createdSaleIds, ...labour.map((e) => e.id)] } },
        });
        await prisma.expense.deleteMany({ where: { batch_id: { in: createdBatchIds } } });
        await prisma.birdSale.deleteMany({ where: { id: { in: createdSaleIds } } });
        await prisma.batchHouseBalance.deleteMany({ where: { batch_id: { in: createdBatchIds } } });
        await prisma.batchHouseAllocation.deleteMany({
            where: { batch_id: { in: createdBatchIds } },
        });
        await prisma.weightRecords.deleteMany({ where: { batch_id: { in: createdBatchIds } } }); // the Day-1 start weight
        await prisma.batches.deleteMany({ where: { id: { in: createdBatchIds } } });
        await prisma.houses.delete({ where: { id: houseId } });
        await purgeAuditLog({ where: { changed_by_id: profileId } });
        await prisma.profiles.delete({ where: { id: profileId } });
    });

    test("create decrements BatchHouseBalance and computes total_amount = net_weight * price_per_kg", async () => {
        const batch = await newRunningBatch(1000);

        const sale = await BirdSaleService.create({
            batch_id: batch.id,
            house_id: houseId,
            sale_date: new Date(),
            grade: "HIGH",
            birds_count: 200,
            dholta_in_g: 500,
            total_katha: 10,
            total_weight: 400,
            net_weight: 395.5,
            price_per_kg: 150,
            paid_amount: 0,
            recorded_by_id: profileId,
        });
        createdSaleIds.push(sale!.id);

        expect(sale!.total_amount.toNumber()).toBeCloseTo(395.5 * 150, 2);
        expect(sale!.due_amount.toNumber()).toBeCloseTo(395.5 * 150, 2);

        const balance = await prisma.batchHouseBalance.findUnique({
            where: { batch_id_house_id: { batch_id: batch.id, house_id: houseId } },
        });
        expect(balance?.quantity).toBe(800);
    });

    test("a part-filled last crate is stored as a fractional crate count", async () => {
        const batch = await newRunningBatch(100);
        const sale = await BirdSaleService.create({
            batch_id: batch.id,
            house_id: houseId,
            sale_date: new Date(),
            grade: "HIGH",
            birds_count: 50,
            dholta_in_g: 400,
            total_katha: 6.25,
            total_weight: 100,
            net_weight: 97.5,
            price_per_kg: 200,
            paid_amount: 0,
            recorded_by_id: profileId,
        });
        createdSaleIds.push(sale!.id);
        expect(sale!.total_katha.toNumber()).toBe(6.25);
    });

    test("labour_cost books a DIRECT LABOR expense on the batch, paid from the account given", async () => {
        const batch = await newRunningBatch(100);
        const account = await sharedInstrumentId();
        const sale = await BirdSaleService.create({
            batch_id: batch.id,
            house_id: houseId,
            sale_date: new Date(),
            grade: "LOW",
            birds_count: 20,
            dholta_in_g: 0,
            total_katha: 2,
            total_weight: 30,
            net_weight: 30,
            price_per_kg: 180,
            paid_amount: 0,
            labour_cost: 1200,
            labour_paid_from_instrument_id: account,
            recorded_by_id: profileId,
        });
        createdSaleIds.push(sale!.id);
        const [expense] = await prisma.expense.findMany({ where: { batch_id: batch.id } });
        expect(expense).toMatchObject({ category: "LABOR", cost_type: "DIRECT" });
        expect(expense!.amount.toNumber()).toBe(1200);
        const paid = await prisma.payment.findFirstOrThrow({
            where: { ref_type: "EXPENSE", ref_id: expense!.id },
        });
        expect(paid).toMatchObject({ direction: "OUTGOING", from_instrument_id: account });
    });

    test("labour paid from an account with no labour cost is refused by the validator", () => {
        const r = createBirdSaleSchema.safeParse({
            batch_id: crypto.randomUUID(),
            house_id: crypto.randomUUID(),
            sale_date: "2026-10-01",
            grade: "HIGH",
            birds_count: 1,
            dholta_in_g: 0,
            total_katha: 1,
            total_weight: 1,
            net_weight: 1,
            price_per_kg: 1,
            labour_paid_from_instrument_id: crypto.randomUUID(),
        });
        expect(r.success).toBe(false);
    });

    test("selling more birds than the house balance throws a conflict and doesn't write a row", async () => {
        const batch = await newRunningBatch(50);

        await expect(
            BirdSaleService.create({
                batch_id: batch.id,
                house_id: houseId,
                sale_date: new Date(),
                grade: "LOW",
                birds_count: 500,
                dholta_in_g: 100,
                total_katha: 5,
                total_weight: 100,
                net_weight: 98,
                price_per_kg: 140,
                paid_amount: 0,
                recorded_by_id: profileId,
            }),
        ).rejects.toMatchObject({ status: 409 });

        const saleCount = await prisma.birdSale.count({ where: { batch_id: batch.id } });
        expect(saleCount).toBe(0);
        const balance = await prisma.batchHouseBalance.findUnique({
            where: { batch_id_house_id: { batch_id: batch.id, house_id: houseId } },
        });
        expect(balance?.quantity).toBe(50);
    });

    test("a sale split across houses decrements each house by its own count", async () => {
        const batch = await newRunningBatch(300);
        const second = await prisma.houses.create({
            data: { name: "BirdSale House 2", type: "GROWER", number: houseNumber() },
        });
        await prisma.batchHouseBalance.create({
            data: { batch_id: batch.id, house_id: second.id, quantity: 100 },
        });
        try {
            const sale = await BirdSaleService.create({
                batch_id: batch.id,
                houses: [
                    { house_id: houseId, birds_count: 120 },
                    { house_id: second.id, birds_count: 80 },
                ],
                sale_date: new Date(),
                grade: "HIGH",
                birds_count: 200,
                dholta_in_g: 300,
                total_katha: 20,
                total_weight: 400,
                net_weight: 394,
                price_per_kg: 150,
                paid_amount: 0,
                recorded_by_id: profileId,
            });
            createdSaleIds.push(sale!.id);
            expect(sale!.houses).toHaveLength(2);

            const balances = await prisma.batchHouseBalance.findMany({
                where: { batch_id: batch.id },
            });
            const left = Object.fromEntries(balances.map((b) => [b.house_id, b.quantity]));
            expect(left).toEqual({ [houseId]: 180, [second.id]: 20 });

            // One house short rolls the whole sale back, the other house included.
            await expect(
                BirdSaleService.create({
                    batch_id: batch.id,
                    houses: [
                        { house_id: houseId, birds_count: 10 },
                        { house_id: second.id, birds_count: 50 },
                    ],
                    sale_date: new Date(),
                    grade: "HIGH",
                    birds_count: 60,
                    dholta_in_g: 300,
                    total_katha: 6,
                    total_weight: 120,
                    net_weight: 118,
                    price_per_kg: 150,
                    paid_amount: 0,
                    recorded_by_id: profileId,
                }),
            ).rejects.toMatchObject({ status: 409 });
            const after = await prisma.batchHouseBalance.findUnique({
                where: { batch_id_house_id: { batch_id: batch.id, house_id: houseId } },
            });
            expect(after?.quantity).toBe(180);
        } finally {
            await prisma.birdSale.deleteMany({ where: { batch_id: batch.id } });
            await prisma.batchHouseBalance.deleteMany({ where: { house_id: second.id } });
            await prisma.houses.delete({ where: { id: second.id } });
        }
    });

    test("houses must add up to birds_count, and house_id and houses can't both be given", () => {
        const base = {
            batch_id: crypto.randomUUID(),
            sale_date: new Date().toISOString(),
            grade: "HIGH",
            birds_count: 100,
            dholta_in_g: 100,
            total_katha: 5,
            total_weight: 100,
            net_weight: 98,
            price_per_kg: 140,
        };
        const a = crypto.randomUUID();
        const b = crypto.randomUUID();
        const split = (x: number, y: number) => [
            { house_id: a, birds_count: x },
            { house_id: b, birds_count: y },
        ];
        expect(createBirdSaleSchema.safeParse({ ...base, houses: split(60, 40) }).success).toBe(
            true,
        );
        expect(createBirdSaleSchema.safeParse({ ...base, houses: split(60, 30) }).success).toBe(
            false,
        );
        expect(
            createBirdSaleSchema.safeParse({ ...base, house_id: a, houses: split(60, 40) }).success,
        ).toBe(false);
        expect(createBirdSaleSchema.safeParse(base).success).toBe(false);
    });

    test("mismatched male_count + female_count vs birds_count is rejected by the validator", () => {
        const result = createBirdSaleSchema.safeParse({
            batch_id: crypto.randomUUID(),
            house_id: crypto.randomUUID(),
            sale_date: new Date().toISOString(),
            grade: "HIGH",
            male_count: 10,
            female_count: 10,
            birds_count: 25,
            dholta_in_g: 100,
            total_katha: 5,
            total_weight: 100,
            net_weight: 98,
            price_per_kg: 140,
            recorded_by_id: crypto.randomUUID(),
        });
        expect(result.success).toBe(false);
    });

    test("paid_amount exceeding computed total_amount throws bad-request", async () => {
        const batch = await newRunningBatch(100);

        await expect(
            BirdSaleService.create({
                batch_id: batch.id,
                house_id: houseId,
                sale_date: new Date(),
                grade: "CULL",
                birds_count: 10,
                dholta_in_g: 50,
                total_katha: 2,
                total_weight: 20,
                net_weight: 19,
                price_per_kg: 100,
                paid_amount: 99999,
                recorded_by_id: profileId,
            }),
        ).rejects.toMatchObject({ status: 400 });
    });

    test("getAll filters by date_from/date_to and grade", async () => {
        const batch = await newRunningBatch(500);

        const cullSale = await BirdSaleService.create({
            batch_id: batch.id,
            house_id: houseId,
            sale_date: new Date(),
            grade: "CULL",
            birds_count: 20,
            dholta_in_g: 50,
            total_katha: 2,
            total_weight: 20,
            net_weight: 19,
            price_per_kg: 100,
            paid_amount: 0,
            recorded_by_id: profileId,
        });
        createdSaleIds.push(cullSale!.id);

        const oldHighSale = await BirdSaleService.create({
            batch_id: batch.id,
            house_id: houseId,
            sale_date: new Date(Date.now() - 10 * 86_400_000),
            grade: "HIGH",
            birds_count: 20,
            dholta_in_g: 50,
            total_katha: 2,
            total_weight: 20,
            net_weight: 19,
            price_per_kg: 100,
            paid_amount: 0,
            recorded_by_id: profileId,
        });
        createdSaleIds.push(oldHighSale!.id);

        const { birdSales: gradeFiltered } = await BirdSaleService.getAll({
            page: 1,
            limit: 100,
            grade: "CULL",
        });
        expect(gradeFiltered.some((s) => s.id === cullSale!.id)).toBe(true);
        expect(gradeFiltered.some((s) => s.id === oldHighSale!.id)).toBe(false);

        const { birdSales: dateFiltered } = await BirdSaleService.getAll({
            page: 1,
            limit: 100,
            date_from: new Date(Date.now() - 86_400_000),
        });
        expect(dateFiltered.some((s) => s.id === cullSale!.id)).toBe(true);
        expect(dateFiltered.some((s) => s.id === oldHighSale!.id)).toBe(false);
    });
    test("summary totals move by exactly the bird sale just created", async () => {
        const batch = await newRunningBatch(500);
        const before = await BirdSaleService.summary({});

        const sale = await BirdSaleService.create({
            batch_id: batch.id,
            house_id: houseId,
            sale_date: new Date(),
            grade: "HIGH",
            birds_count: 10,
            dholta_in_g: 0,
            total_katha: 1,
            total_weight: 20,
            net_weight: 20,
            price_per_kg: 5,
            paid_amount: 40,
            paid_to_instrument_id: await sharedInstrumentId(),
            recorded_by_id: profileId,
        });
        createdSaleIds.push(sale!.id);

        const after = await BirdSaleService.summary({});
        expect(after.count - before.count).toBe(1);
        expect(after.total_birds - before.total_birds).toBe(10);
        expect(parseFloat(after.total_revenue) - parseFloat(before.total_revenue)).toBeCloseTo(
            100,
            2,
        );
        expect(parseFloat(after.total_due) - parseFloat(before.total_due)).toBeCloseTo(60, 2);
    });

    test("list and detail rows carry the true paid and due, payments made later included", async () => {
        const batch = await newRunningBatch(100);
        const account = await sharedInstrumentId();
        const sale = await BirdSaleService.create({
            batch_id: batch.id,
            house_id: houseId,
            sale_date: new Date(),
            grade: "HIGH",
            birds_count: 10,
            dholta_in_g: 0,
            total_katha: 1,
            total_weight: 20,
            net_weight: 20,
            price_per_kg: 50, // 1000
            discount_amount: 100, // owed 900
            paid_amount: 300,
            paid_to_instrument_id: account,
            recorded_by_id: profileId,
        });
        createdSaleIds.push(sale!.id);
        await PaymentService.create({
            ref_type: "BIRD_SALE",
            ref_id: sale!.id,
            amount: 200,
            payment_date: new Date(),
            to_instrument_id: account,
        });

        const detail = await BirdSaleService.getById(sale!.id);
        expect([detail.paid, detail.due]).toEqual(["500.00", "400.00"]);
        // The stored snapshot is still in the response for old clients.
        expect(detail.paid_amount.toNumber()).toBe(0);
        expect(detail.due_amount.toNumber()).toBe(900);

        const { birdSales } = await BirdSaleService.getAll({ page: 1, limit: 100 });
        const row = birdSales.find((s) => s.id === sale!.id)!;
        expect([row.paid, row.due]).toEqual(["500.00", "400.00"]);
    });

    describe("client_key", () => {
        const sellBirds = (batch_id: string, birds_count: number, client_key?: string) =>
            BirdSaleService.create({
                batch_id,
                house_id: houseId,
                sale_date: new Date(),
                grade: "HIGH",
                birds_count,
                dholta_in_g: 100,
                total_katha: 2,
                total_weight: 20,
                net_weight: 19,
                price_per_kg: 100,
                paid_amount: 0,
                recorded_by_id: profileId,
                ...(client_key !== undefined && { client_key }),
            });
        const birdsLeft = async (batch_id: string) =>
            (
                await prisma.batchHouseBalance.findUnique({
                    where: { batch_id_house_id: { batch_id, house_id: houseId } },
                })
            )?.quantity;

        test("same client_key twice saves one bird sale and takes the birds out once", async () => {
            const batch = await newRunningBatch(100);
            const key = crypto.randomUUID();
            const a = await sellBirds(batch.id, 10, key);
            createdSaleIds.push(a!.id);
            const b = await sellBirds(batch.id, 10, key);
            expect(b!.id).toBe(a!.id);
            // A repeat comes back shaped like a fresh create.
            expect(b!.houses).toHaveLength(1);
            expect(await prisma.birdSale.count({ where: { client_key: key } })).toBe(1);
            expect(await birdsLeft(batch.id)).toBe(90);
        });

        test("two concurrent sends with one key save once, even when the house holds exactly that many birds", async () => {
            const batch = await newRunningBatch(10);
            const key = crypto.randomUUID();
            const [a, b] = await Promise.all([
                sellBirds(batch.id, 10, key),
                sellBirds(batch.id, 10, key),
            ]);
            createdSaleIds.push(a!.id);
            expect(a!.id).toBe(b!.id);
            expect(await prisma.birdSale.count({ where: { client_key: key } })).toBe(1);
            expect(await birdsLeft(batch.id)).toBe(0);
        });

        test("no client_key still saves every time", async () => {
            const batch = await newRunningBatch(100);
            const a = await sellBirds(batch.id, 10);
            const b = await sellBirds(batch.id, 10);
            createdSaleIds.push(a!.id, b!.id);
            expect(b!.id).not.toBe(a!.id);
            expect(await birdsLeft(batch.id)).toBe(80);
        });
    });
});

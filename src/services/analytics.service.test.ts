import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import prisma from "@lib/db";
import { BatchService } from "./batch.service";
import { BirdSaleService } from "./bird-sale.service";
import { ConsumptionService } from "./consumption.service";
import { AnalyticsService, kgPerBaseUnit } from "./analytics.service";
import { BatchPnlService } from "./batch-pnl.service";
import { Prisma } from "../../prisma/generated/prisma/client";
import { AppError } from "@lib/app-error";
import { farmDay } from "@lib/farm-day";
import {
    houseNumber,
    sharedInstrumentId,
    sharedWarehouseId,
    purgeAuditLog,
} from "@lib/test-fixtures";
import {
    cleanReturnedSales,
    makeOwingAfterRefund,
    makeReturnedSale,
} from "@lib/returned-sale-fixture";
import { cleanCustomers, makeCustomer } from "@lib/customer-test-fixtures";

let houseId: string;
let profileId: string;
let batchId: string;
let feedItemId: string;
let saleId: string;

describe("AnalyticsService", () => {
    beforeAll(async () => {
        const house = await prisma.houses.create({
            data: { name: "Analytics House", type: "BROODER", number: houseNumber() },
        });
        houseId = house.id;
        const profile = await prisma.profiles.create({
            data: {
                name: "Analytics Recorder",
                mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                role: "ADMIN",
            },
        });
        profileId = profile.id;

        const batch = await BatchService.create({
            batch_code: `ANALYTICS-${crypto.randomUUID()}`,
            breed: "CLASSIC",
            expected_selling_date: new Date(Date.now() + 30 * 86400_000),
            initial_chick_count: 1000,
            init_chicks_avg_wt: 40,
            house_id: houseId,
            recorded_by_id: profileId,
        });
        batchId = batch!.id;

        // 20 died -> 2% cumulative mortality
        await prisma.mortalityLog.create({
            data: {
                batch_id: batchId,
                house_id: houseId,
                count_died: 20,
                date: new Date(),
                recorded_by_id: profileId,
                idempotency_key: crypto.randomUUID(),
            },
        });
        await prisma.batchHouseBalance.update({
            where: { batch_id_house_id: { batch_id: batchId, house_id: houseId } },
            data: { quantity: { decrement: 20 } },
        });

        await prisma.weightRecords.create({
            data: {
                batch_id: batchId,
                house_id: houseId,
                average_wt_grams: 500,
                sample_size: 30,
                // a later day than the start-weight record BatchService.create writes today -- the farm's day,
                // not UTC's, or between midnight and 6am in Dhaka both land on the same date
                date: new Date(farmDay(new Date()).getTime() + 86_400_000),
                measured_by_id: profileId,
                idempotency_key: crypto.randomUUID(),
            },
        });

        // direct expense of 2000 for this batch
        await prisma.expense.create({
            data: {
                batch_id: batchId,
                category: "VET_FEE",
                cost_type: "DIRECT",
                amount: 2000,
                date: new Date(),
                recorded_by_id: profileId,
            },
        });

        // sell 300 birds for a known revenue figure
        await BirdSaleService.create({
            batch_id: batchId,
            house_id: houseId,
            sale_date: new Date(),
            grade: "HIGH",
            birds_count: 300,
            dholta_in_g: 500,
            total_katha: 10,
            total_weight: 600,
            net_weight: 590,
            price_per_kg: 200,
            paid_amount: 0,
            recorded_by_id: profileId,
        });

        // a plain Sale (no line items needed at the DB level) with a known partial payment,
        // so outstanding_receivables coverage isn't limited to the BirdSale half of the aggregate
        const sale = await prisma.sale.create({
            data: {
                sale_date: new Date(),
                total: 500,
                paid_amount: 200,
                due_amount: 300,
                recorded_by_id: profileId,
            },
        });
        saleId = sale.id;

        const feedItem = await prisma.item.create({
            data: {
                name: `Analytics Feed ${crypto.randomUUID()}`,
                normalized_key: `analytics-feed-${crypto.randomUUID()}`,
                category: "FEED",
                unit: "BAG",
            },
        });
        feedItemId = feedItem.id;
        await prisma.consumption.create({
            data: {
                batch_id: batchId,
                house_id: houseId,
                item_id: feedItemId,
                quantity: 5,
                unit: "BAG",
                base_quantity: 5,
                date: new Date(),
                recorded_by_id: profileId,
                idempotency_key: crypto.randomUUID(),
            },
        });
    });

    afterAll(async () => {
        await prisma.sale.delete({ where: { id: saleId } });
        await prisma.consumption.deleteMany({ where: { item_id: feedItemId } });
        await prisma.item.delete({ where: { id: feedItemId } });
        await prisma.birdSale.deleteMany({ where: { batch_id: batchId } });
        await prisma.expense.deleteMany({ where: { batch_id: batchId } });
        await prisma.weightRecords.deleteMany({ where: { batch_id: batchId } });
        await prisma.mortalityLog.deleteMany({ where: { batch_id: batchId } });
        await prisma.batchHouseBalance.deleteMany({ where: { batch_id: batchId } });
        await prisma.batchHouseAllocation.deleteMany({ where: { batch_id: batchId } });
        await prisma.weightRecords.deleteMany({ where: { batch_id: batchId } }); // the Day-1 start weight
        await prisma.batches.delete({ where: { id: batchId } });
        await prisma.houses.delete({ where: { id: houseId } });
        await purgeAuditLog({ where: { changed_by_id: profileId } });
        await prisma.profiles.delete({ where: { id: profileId } });
    });

    test("farmOverview counts this batch among active batches and live birds", async () => {
        const overview = await AnalyticsService.farmOverview();
        expect(overview.active_batch_count).toBeGreaterThanOrEqual(1);
        expect(overview.total_birds_alive).toBeGreaterThanOrEqual(680); // 1000 - 20 died - 300 sold
    });

    test("batchPerformance computes cumulative mortality rate and live count", async () => {
        const performance = await AnalyticsService.batchPerformance(batchId);
        expect(performance.live_count).toBe(680); // 1000 - 20 - 300
        expect(performance.cumulative_died).toBe(20);
        expect(performance.cumulative_mortality_rate).toBeCloseTo(0.02, 4);
        expect(performance.latest_average_weight_grams).toBe(500);
    });

    test("batchesPerformance('RUNNING') includes this batch with the same numbers as the single-batch endpoint", async () => {
        const rows = await AnalyticsService.batchesPerformance("RUNNING");
        const row = rows.find((r) => r.batch_id === batchId);
        expect(row).toBeDefined();
        expect(row!.live_count).toBe(680);
        expect(row!.cumulative_died).toBe(20);
        expect(row!.cumulative_mortality_rate).toBeCloseTo(0.02, 4);
        expect(row!.latest_average_weight_grams).toBe(500);
    });

    test("batchesPerformance with no status filter includes batches of any status", async () => {
        const rows = await AnalyticsService.batchesPerformance(undefined);
        expect(rows.some((r) => r.batch_id === batchId)).toBe(true);
    });

    test("batchPerformance on unknown batch throws not-found", async () => {
        await expect(
            AnalyticsService.batchPerformance("00000000-0000-0000-0000-000000000000"),
        ).rejects.toBeInstanceOf(AppError);
    });

    test("batchPnl computes revenue - direct expenses, revenue = 590 * 200 = 118000", async () => {
        const pnl = await AnalyticsService.batchPnl(batchId);
        expect(pnl.revenue.toNumber()).toBe(118000);
        expect(pnl.direct_expenses.toNumber()).toBe(2000);
        expect(pnl.profit.toNumber()).toBe(118000 - 2000); // no purchase cost or depreciation in this scenario
    });

    test("financialDashboard includes this batch's bird sale revenue and expense for the current month", async () => {
        const dashboard = await AnalyticsService.financialDashboard({});
        expect(dashboard.revenue.toNumber()).toBeGreaterThanOrEqual(118000 + 500);
        expect(dashboard.expenses.toNumber()).toBeGreaterThanOrEqual(2000);
        // outstanding_receivables = Sale.due_amount sum + BirdSale.due_amount sum -- assert the combined
        // total, not just the BirdSale half, so a deleted Sale aggregate would fail this test
        expect(dashboard.outstanding_receivables.toNumber()).toBeGreaterThanOrEqual(118000 + 300);
    });

    test("mortalityTrend includes today's seeded 20 deaths within the default window", async () => {
        const trend = await AnalyticsService.mortalityTrend(30);
        const today = new Date().toISOString().slice(0, 10);
        const todayRow = trend.find((r) => r.date === today);
        expect(todayRow).toBeDefined();
        expect(todayRow!.died).toBeGreaterThanOrEqual(20);
    });

    test("mortalityTrend sums same-day logs at different times into one entry", async () => {
        const afternoon = new Date();
        afternoon.setHours(14, 0, 0, 0);

        const extraLog = await prisma.mortalityLog.create({
            data: {
                batch_id: batchId,
                house_id: houseId,
                count_died: 3,
                date: afternoon,
                recorded_by_id: profileId,
                idempotency_key: crypto.randomUUID(),
            },
        });

        try {
            const trend = await AnalyticsService.mortalityTrend(30);
            const today = new Date().toISOString().slice(0, 10);
            const todayRows = trend.filter((r) => r.date === today);
            expect(todayRows.length).toBe(1);
            expect(todayRows[0]!.died).toBeGreaterThanOrEqual(23); // 20 from beforeAll's seed + 3 from this test
        } finally {
            await prisma.mortalityLog.delete({ where: { id: extraLog.id } });
        }
    });

    test("mortalityTrend zero-fills every day and gives rate = died / birds alive", async () => {
        const trend = await AnalyticsService.mortalityTrend(30);
        expect(trend.length).toBe(31); // 30 days back through today
        const today = trend.find((r) => r.date === new Date().toISOString().slice(0, 10))!;
        expect(today.birds_alive).toBeGreaterThanOrEqual(1000); // this batch's 1000 placed, deaths/sales are today
        expect(today.rate).toBeCloseTo(today.died / today.birds_alive, 8);
    });

    test("kgPerBaseUnit: weight base units convert directly, BAG needs a weight ItemUnit", () => {
        const d = (n: number) => new Prisma.Decimal(n);
        expect(kgPerBaseUnit("KG", [])).toBe(1);
        expect(kgPerBaseUnit("G", [])).toBe(0.001);
        expect(kgPerBaseUnit("BAG", [])).toBeNull();
        expect(kgPerBaseUnit("BAG", [{ unit: "KG", factor_to_base: d(0.04) }])).toBeCloseTo(25, 8); // 1 kg = 0.04 bag
        expect(kgPerBaseUnit("BAG", [{ unit: "PCS", factor_to_base: d(10) }])).toBeNull();
    });

    test("batchesPerformance: gain, cost, and FCR null while the 5 BAGs have no kg conversion", async () => {
        const row = (await AnalyticsService.batchesPerformance("RUNNING")).find(
            (r) => r.batch_id === batchId,
        )!;
        // FCR's live weight at the day-2 weighing: 500 g x 680 alive that morning + 590 kg sold before it
        expect(row.weight_kg).toBeCloseTo(340 + 590, 6);
        expect(row.snapshot_day).toBe(2);
        expect(row.feed_kg).toBeNull();
        expect(row.fcr).toBeNull();
        expect(Number(row.cost_to_date)).toBe(2000); // the direct expense; the feed was never purchased (unknown cost)
        expect(row.cost_per_kg).toBeCloseTo(2000 / 930, 2); // the expense was before the day-2 weighing
    });

    test("batchesPerformance cost_to_date is revenue - net_profit: the cost of stock sold counts like the P&L's total cost", async () => {
        const other = await prisma.sale.create({
            data: {
                batch_id: batchId,
                sale_date: new Date(),
                total: 700,
                paid_amount: 0,
                due_amount: 700,
                recorded_by_id: profileId,
                items: {
                    create: {
                        item_id: feedItemId,
                        quantity: 1,
                        unit: "BAG",
                        unit_price: 700,
                        total_price: 700,
                        cost_total: 400,
                    },
                },
            },
        });
        try {
            const row = (await AnalyticsService.batchesPerformance("RUNNING")).find(
                (r) => r.batch_id === batchId,
            )!;
            expect(row.cost_to_date).toBe(2400); // the 2000 expense + 400 the stock sold cost
            const st = await BatchPnlService.statement(batchId);
            expect(row.cost_to_date).toBe(Number((st.revenue.net - st.net_profit).toFixed(2)));
        } finally {
            await prisma.saleItem.deleteMany({ where: { sale_id: other.id } });
            await prisma.sale.delete({ where: { id: other.id } });
        }
    });

    test("batchesPerformance computes FCR once the feed bag has a kg conversion; feedTrend sums it as KG", async () => {
        const conversion = await prisma.itemUnit.create({
            data: { item_id: feedItemId, unit: "KG", factor_to_base: 0.04 }, // 25 kg bags
        });
        try {
            const row = (await AnalyticsService.batchesPerformance("RUNNING")).find(
                (r) => r.batch_id === batchId,
            )!;
            expect(row.feed_kg).toBeCloseTo(125, 6);
            // day 1's feed against the gain at the day-2 weighing: 930 kg live - 1000 chicks x 40 g
            expect(row.fcr).toBeCloseTo(125 / 890, 3);

            const today = new Date().toISOString().slice(0, 10);
            const trend = await AnalyticsService.feedTrend(30);
            expect(
                parseFloat(trend.find((r) => r.date === today && r.unit === "KG")!.quantity),
            ).toBeGreaterThanOrEqual(125);
        } finally {
            await prisma.itemUnit.delete({ where: { id: conversion.id } });
        }
    });

    test("feedTrend groups today's 5-BAG consumption by date and unit", async () => {
        const trend = await AnalyticsService.feedTrend(30);
        const today = new Date().toISOString().slice(0, 10);
        const todayBagRow = trend.find((r) => r.date === today && r.unit === "BAG");
        expect(todayBagRow).toBeDefined();
        expect(parseFloat(todayBagRow!.quantity)).toBeGreaterThanOrEqual(5);
    });

    test("consumptionByCategory values a non-base-unit consumption using base_quantity, not raw quantity", async () => {
        const kgItem = await prisma.item.create({
            data: {
                name: `Analytics Conversion Item ${crypto.randomUUID()}`,
                normalized_key: `analytics-conversion-item-${crypto.randomUUID()}`,
                category: "FEED",
                unit: "KG",
            },
        });
        const itemUnit = await prisma.itemUnit.create({
            data: { item_id: kgItem.id, unit: "BAG", factor_to_base: 50, is_usable: true },
        });
        const purchase = await prisma.purchase.create({
            data: {
                warehouse_id: await sharedWarehouseId(),
                purchase_date: new Date(),
                total_amount: 1000,
                paid_amount: 0,
                due_amount: 1000,
                recorded_by_id: profileId,
            },
        });
        await prisma.purchaseItem.create({
            data: {
                purchase_id: purchase.id,
                item_id: kgItem.id,
                quantity: 2,
                unit: "BAG",
                base_quantity: 100, // 2 BAG * 50 KG/BAG -- avg cost = 1000 / 100 = 10 per KG (base unit)
                unit_price: 500,
                total_price: 1000,
            },
        });

        // Simulate a prior transfer having landed 50 KG (1 BAG) at this house.
        await prisma.stockLedger.create({
            data: {
                item_id: kgItem.id,
                quantity: 50,
                direction: "IN",
                reason: "TRANSFER",
                ref_type: "TRANSFER",
                ref_id: crypto.randomUUID(),
                idempotency_key: crypto.randomUUID(),
                location_type: "HOUSE",
                location_id: houseId,
            },
        });

        // entered as 1 BAG -> base_quantity 50 KG. Valued at base_quantity: 50 * 10 = 500.
        // The pre-fix bug valued raw quantity instead: 1 * 10 = 10.
        const consumption = await ConsumptionService.create({
            house_id: houseId,
            item_id: kgItem.id,
            quantity: 1,
            unit: "BAG",
            date: new Date(),
            recorded_by_id: profileId,
        });

        try {
            const rows = await AnalyticsService.consumptionByCategory(30);
            const feedRow = rows.find((r) => r.category === "FEED");
            expect(feedRow).toBeDefined();
            expect(parseFloat(feedRow!.total)).toBeGreaterThanOrEqual(499.99);
        } finally {
            await prisma.consumption.delete({ where: { id: consumption!.id } });
            await prisma.stockLedger.deleteMany({ where: { item_id: kgItem.id } });
            await prisma.purchaseItem.deleteMany({ where: { item_id: kgItem.id } });
            await prisma.purchase.delete({ where: { id: purchase.id } });
            await prisma.itemUnit.delete({ where: { id: itemUnit.id } });
            await prisma.item.delete({ where: { id: kgItem.id } });
        }
    });

    test("salesTrend reports today's revenue and volume-weighted avg price", async () => {
        const trend = await AnalyticsService.salesTrend(30);
        const today = new Date().toISOString().slice(0, 10);
        const todayRow = trend.find((r) => r.date === today);
        expect(todayRow).toBeDefined();
        expect(parseFloat(todayRow!.revenue)).toBeGreaterThanOrEqual(118000);
        expect(parseFloat(todayRow!.avg_price_per_kg)).toBeCloseTo(200, 0);
    });

    test("expenseBreakdown groups the seeded VET_FEE expense by category for the current month", async () => {
        const breakdown = await AnalyticsService.expenseBreakdown();
        const vetFeeRow = breakdown.find((r) => r.category === "VET_FEE");
        expect(vetFeeRow).toBeDefined();
        expect(parseFloat(vetFeeRow!.total)).toBeGreaterThanOrEqual(2000);
    });

    test("revenueVsExpenses' current month includes the seeded bird-sale revenue and expense", async () => {
        const rows = await AnalyticsService.revenueVsExpenses(6);
        const thisMonth = new Date().toISOString().slice(0, 7);
        const currentRow = rows.find((r) => r.month === thisMonth);
        expect(currentRow).toBeDefined();
        expect(parseFloat(currentRow!.revenue)).toBeGreaterThanOrEqual(118000);
        expect(parseFloat(currentRow!.expenses)).toBeGreaterThanOrEqual(2000);
    });

    test("salesByProductLine folds BirdSale revenue into a BIRD entry and buckets SaleItem revenue by Item.category", async () => {
        const wasteItem = await prisma.item.create({
            data: {
                name: `Manure ${crypto.randomUUID()}`,
                normalized_key: `manure-${crypto.randomUUID()}`,
                category: "WASTE",
                unit: "BAG",
            },
        });
        const wasteSale = await prisma.sale.create({
            data: {
                sale_date: new Date(),
                total: 300,
                paid_amount: 0,
                due_amount: 300,
                recorded_by_id: profileId,
            },
        });
        await prisma.saleItem.create({
            data: {
                sale_id: wasteSale.id,
                item_id: wasteItem.id,
                quantity: 10,
                unit: "BAG",
                unit_price: 30,
                total_price: 300,
            },
        });

        try {
            const rows = await AnalyticsService.salesByProductLine(30);
            const birdRow = rows.find((r) => r.category === "BIRD");
            const wasteRow = rows.find((r) => r.category === "WASTE");
            expect(birdRow).toBeDefined();
            expect(parseFloat(birdRow!.revenue)).toBeGreaterThanOrEqual(118000);
            expect(wasteRow).toBeDefined();
            expect(parseFloat(wasteRow!.revenue)).toBeGreaterThanOrEqual(300);
        } finally {
            await prisma.saleItem.deleteMany({ where: { sale_id: wasteSale.id } });
            await prisma.sale.delete({ where: { id: wasteSale.id } });
            await prisma.item.delete({ where: { id: wasteItem.id } });
        }
    });

    test("revenue, dues, product lines and debtors net out returns and refunds", async () => {
        const account = await sharedInstrumentId();
        const customer = await makeCustomer();
        const thisMonth = new Date().toISOString().slice(0, 7);
        const snap = async () => {
            const [dash, months, lines] = await Promise.all([
                AnalyticsService.financialDashboard({}),
                AnalyticsService.revenueVsExpenses(1),
                AnalyticsService.salesByProductLine(30),
            ]);
            return {
                revenue: dash.revenue.toNumber(),
                receivables: dash.outstanding_receivables.toNumber(),
                month: parseFloat(months.find((r) => r.month === thisMonth)!.revenue),
                line: parseFloat(lines.find((r) => r.category === "OTHER")?.revenue ?? "0"),
            };
        };
        const before = await snap();
        const ids: string[] = [];
        try {
            // Both 900 with a bag (180) back. A was paid in full and refunded; B (a customer's) paid 500, so the credit
            // comes off the 400 still owed and leaves 220.
            ids.push(
                await makeReturnedSale({ actor: profileId, account, date: new Date() }),
                await makeReturnedSale({
                    actor: profileId,
                    account,
                    date: new Date(),
                    paid: 500,
                    customer_id: customer,
                }),
            );
            const after = await snap();
            expect(after.revenue - before.revenue).toBeCloseTo(1440, 2);
            expect(after.receivables - before.receivables).toBeCloseTo(220, 2);
            expect(after.month - before.month).toBeCloseTo(1440, 2);
            expect(after.line - before.line).toBeCloseTo(1440, 2);
            const debtors = await AnalyticsService.topOutstandingCustomers(100_000);
            expect(debtors.find((d) => d.customer_id === customer)?.due).toBe("220");
        } finally {
            await cleanReturnedSales(ids);
            await cleanCustomers({ customers: [customer], accounts: [], profiles: [] });
        }
    });

    test("top debtors: money given back on a sale that still owes is owed again", async () => {
        const customer = await makeCustomer();
        const ids: string[] = [];
        try {
            // 900, 500 paid, 540 back (140 refunded), a 200 receipt removed: 900 - 540 - (300 - 140) = 200 owed.
            // Without the refund it would read 60.
            ids.push(
                await makeOwingAfterRefund({
                    actor: profileId,
                    account: await sharedInstrumentId(),
                    date: new Date(),
                    customer_id: customer,
                }),
            );
            const debtors = await AnalyticsService.topOutstandingCustomers(100_000);
            expect(debtors.find((d) => d.customer_id === customer)?.due).toBe("200");
        } finally {
            await cleanReturnedSales(ids);
            await cleanCustomers({ customers: [customer], accounts: [], profiles: [] });
        }
    });

    test("salesByProductLine keeps what stayed sold of a line to the paisa: 1 of 3 units back on a 100 line is 66.67", async () => {
        // A category of its own, so the row is this line alone.
        const category = await prisma.itemCategory.create({
            data: { code: `TEST_${crypto.randomUUID()}`, label: "Product line fixture" },
        });
        const item = await prisma.item.create({
            data: {
                name: `Line ${crypto.randomUUID()}`,
                normalized_key: `line-${crypto.randomUUID()}`,
                category: category.code,
                unit: "BAG",
            },
        });
        const sale = await prisma.sale.create({
            data: {
                sale_date: new Date(),
                total: 100,
                paid_amount: 0,
                due_amount: 100,
                recorded_by_id: profileId,
            },
        });
        await prisma.saleItem.create({
            data: {
                sale_id: sale.id,
                item_id: item.id,
                quantity: 3,
                returned_quantity: 1,
                unit: "BAG",
                unit_price: 33.33,
                total_price: 100,
            },
        });
        try {
            const rows = await AnalyticsService.salesByProductLine(30);
            expect(rows.find((r) => r.category === category.code)?.revenue).toBe("66.67");
        } finally {
            await prisma.saleItem.deleteMany({ where: { sale_id: sale.id } });
            await prisma.sale.delete({ where: { id: sale.id } });
            await prisma.item.delete({ where: { id: item.id } });
            await prisma.itemCategory.delete({ where: { id: category.id } });
        }
    });

    test("birdGradeDistribution groups today's seeded HIGH-grade sale", async () => {
        const rows = await AnalyticsService.birdGradeDistribution(30);
        const highRow = rows.find((r) => r.grade === "HIGH");
        expect(highRow).toBeDefined();
        expect(highRow!.birds_count).toBeGreaterThanOrEqual(300);
        expect(parseFloat(highRow!.revenue)).toBeGreaterThanOrEqual(118000);
    });

    test("grade distribution carries net weight so avg price/kg is derivable", async () => {
        const rows = await AnalyticsService.birdGradeDistribution(30);
        const highRow = rows.find((r) => r.grade === "HIGH");
        expect(highRow).toBeDefined();
        expect(parseFloat(highRow!.net_weight)).toBeGreaterThan(0);
        expect(parseFloat(highRow!.revenue) / parseFloat(highRow!.net_weight)).toBeGreaterThan(0);
    });

    test("top outstanding customers ranks by summed due across both sale types", async () => {
        const rows = await AnalyticsService.topOutstandingCustomers(5);
        expect(Array.isArray(rows)).toBe(true);
        expect(rows.length).toBeLessThanOrEqual(5);
        for (const row of rows) {
            expect(parseFloat(row.due)).toBeGreaterThan(0);
            expect(typeof row.customer_name).toBe("string");
        }
        const dues = rows.map((r) => parseFloat(r.due));
        expect([...dues].sort((a, b) => b - a)).toEqual(dues);
    });

    test("purchasesByCategory buckets PurchaseItem cost by Item.category", async () => {
        const item = await prisma.item.create({
            data: {
                name: `Analytics Purchase Item ${crypto.randomUUID()}`,
                normalized_key: `analytics-purchase-item-${crypto.randomUUID()}`,
                category: "EQUIPMENT",
                unit: "UNIT",
            },
        });
        const supplierProfile = await prisma.profiles.create({
            data: {
                name: "Analytics Supplier",
                mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                role: "SUPPLIER",
            },
        });
        const supplier = await prisma.suppliers.create({
            data: { profile_id: supplierProfile.id, role: "DISTRIBUTOR" },
        });
        const purchase = await prisma.purchase.create({
            data: {
                warehouse_id: await sharedWarehouseId(),
                supplier_id: supplier.id,
                purchase_date: new Date(),
                total_amount: 500,
                paid_amount: 0,
                due_amount: 500,
                recorded_by_id: profileId,
            },
        });
        await prisma.purchaseItem.create({
            data: {
                purchase_id: purchase.id,
                item_id: item.id,
                quantity: 5,
                unit: "UNIT",
                base_quantity: 5,
                unit_price: 100,
                total_price: 500,
            },
        });

        try {
            const rows = await AnalyticsService.purchasesByCategory(30);
            const equipmentRow = rows.find((r) => r.category === "EQUIPMENT");
            expect(equipmentRow).toBeDefined();
            expect(parseFloat(equipmentRow!.total)).toBeGreaterThanOrEqual(500);
        } finally {
            await prisma.purchaseItem.deleteMany({ where: { purchase_id: purchase.id } });
            await prisma.purchase.delete({ where: { id: purchase.id } });
            await prisma.item.delete({ where: { id: item.id } });
            await prisma.suppliers.delete({ where: { id: supplier.id } });
            await prisma.profiles.delete({ where: { id: supplierProfile.id } });
        }
    });

    test("purchasesTrend reports today's purchase spend, bucketed by day", async () => {
        const supplierProfile = await prisma.profiles.create({
            data: {
                name: "Trend Supplier",
                mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                role: "SUPPLIER",
            },
        });
        const supplier = await prisma.suppliers.create({
            data: { profile_id: supplierProfile.id, role: "DISTRIBUTOR" },
        });
        const purchase = await prisma.purchase.create({
            data: {
                warehouse_id: await sharedWarehouseId(),
                supplier_id: supplier.id,
                purchase_date: new Date(),
                total_amount: 750,
                paid_amount: 0,
                due_amount: 750,
                recorded_by_id: profileId,
            },
        });

        try {
            const trend = await AnalyticsService.purchasesTrend(30);
            const today = new Date().toISOString().slice(0, 10);
            const todayRow = trend.find((r) => r.date === today);
            expect(todayRow).toBeDefined();
            expect(parseFloat(todayRow!.total)).toBeGreaterThanOrEqual(750);
        } finally {
            await prisma.purchase.delete({ where: { id: purchase.id } });
            await prisma.suppliers.delete({ where: { id: supplier.id } });
            await prisma.profiles.delete({ where: { id: supplierProfile.id } });
        }
    });
});

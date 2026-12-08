import prisma from "@lib/db";
import { Prisma } from "../../prisma/generated/prisma/client";
import { AppError } from "@lib/app-error";
import { getItemAvgCosts } from "@lib/stock-value";
import { chargeRatios, landedTotal } from "@lib/purchase-charges";
import { isNonDepleting } from "@lib/coded-stock";
import { kgPerBaseUnit } from "@lib/unit-conversion";
import { cycleDay } from "@lib/farm-day";
import { batchSnapshots } from "@lib/batch-snapshot";
import { SharedCostService, type SharedMonth } from "@services/shared-cost.service";

/**
 * A batch's profit and loss, as a statement that adds up line by line:
 *
 *   revenue (bird sales, net of discount)
 *   − chicks − feed − medicine & vaccines − bedding & supplements − direct expenses − depreciation
 *   − cost of the stock sold on its other sales (litter is free; bought stock, at what it cost)
 *   = contribution          (what the batch earned before farm-wide costs; the old `profit` field)
 *   − share of farm-wide costs (bird-days, see SharedCostService)
 *   = net profit
 *
 * Stock is costed when used, at its average purchase price; equipment reaches a batch only through
 * depreciation. A running batch shows its figures so far.
 */
export type StatementLine = { section: Section; label: string; amount: number };
export type Section = "CHICKS" | "FEED" | "HEALTH" | "SUPPLIES" | "DIRECT" | "DEPRECIATION";
export const SECTION_LABELS: Record<Section, string> = {
    CHICKS: "Chicks",
    FEED: "Feed",
    HEALTH: "Medicine, vaccines & supplements",
    SUPPLIES: "Bedding & other supplies",
    DIRECT: "Direct expenses",
    DEPRECIATION: "Equipment depreciation",
};
// Supplements (vitamins, minerals, liver tonics) go in the water by course like medicine, so they're read
// together -- as the batch's Consumption tab (BatchStockService) already does.
const HEALTH = new Set(["MEDICINE", "VACCINE", "SUPPLEMENT"]);

const D = (v: Prisma.Decimal | number | string | null | undefined) => new Prisma.Decimal(v ?? 0);
const n = (d: Prisma.Decimal | number) => Number(D(d).toFixed(2));

async function statementFor(batchId: string, shared: SharedMonth[]) {
    const batch = await prisma.batches.findUnique({
        where: { id: batchId },
        include: { houseBalances: true },
    });
    if (!batch) throw AppError.notFound("Batch");

    const [
        sales,
        died,
        chicks,
        consumed,
        direct,
        depreciation,
        deaths,
        weighings,
        moves,
        categories,
        expenseLabels,
        otherSales,
        otherSalesCost,
    ] = await Promise.all([
        prisma.birdSale.findMany({
            where: { batch_id: batchId },
            select: {
                id: true,
                total_amount: true,
                discount_amount: true,
                due_amount: true,
                net_weight: true,
                birds_count: true,
                sale_date: true,
                houses: { select: { house_id: true, birds_count: true } },
            },
        }),
        prisma.mortalityLog.aggregate({ where: { batch_id: batchId }, _sum: { count_died: true } }),
        prisma.purchaseItem.findMany({
            where: { batch_id: batchId },
            select: {
                item_id: true,
                purchase_id: true,
                total_price: true,
                quantity: true,
                purchase: { select: { purchase_date: true } },
            },
        }),
        prisma.consumption.findMany({
            where: { batch_id: batchId },
            select: {
                item_id: true,
                base_quantity: true,
                date: true,
                house_id: true,
                item: {
                    select: {
                        name: true,
                        category: true,
                        unit: true,
                        itemUnits: { select: { unit: true, factor_to_base: true } },
                    },
                },
            },
        }),
        prisma.expense.findMany({
            where: { batch_id: batchId, cost_type: "DIRECT" },
            select: { category: true, amount: true, date: true },
        }),
        prisma.assetDepreciation.findMany({
            where: { batch_id: batchId },
            select: { amount: true, computed_at: true },
        }),
        prisma.mortalityLog.findMany({
            where: { batch_id: batchId },
            select: { date: true, house_id: true, count_died: true },
        }),
        prisma.weightRecords.findMany({
            where: { batch_id: batchId },
            select: { house_id: true, date: true, average_wt_grams: true },
        }),
        prisma.batchHouseAllocation.findMany({
            where: { batch_id: batchId },
            select: { occurred_at: true, from_house_id: true, to_house_id: true, quantity: true, reason: true, weight_baseline: true },
        }),
        prisma.itemCategory.findMany({ select: { code: true, label: true } }),
        prisma.expenseCategoryLookup.findMany({ select: { code: true, label: true } }),
        // Litter and other non-bird sales booked to this batch (often after the flock has gone).
        // Less what returns took back; a cancelled sale is one returned in full, so it adds nothing.
        prisma.sale.aggregate({
            where: { batch_id: batchId },
            _sum: { total: true, returned_total: true },
        }),
        // What that stock cost. SUM skips null, so a line of unknown cost adds nothing rather than a false zero.
        prisma.saleItem.aggregate({
            where: { sale: { batch_id: batchId } },
            _sum: { cost_total: true },
        }),
    ]);
    const catLabel = new Map(categories.map((c) => [c.code, c.label]));
    const expLabel = new Map(expenseLabels.map((c) => [c.code, c.label]));
    const paid = await prisma.payment.aggregate({
        where: { ref_type: "BIRD_SALE", ref_id: { in: sales.map((s) => s.id) } },
        _sum: { amount: true },
    });

    // ── costs ──
    const lines = new Map<string, StatementLine>();
    // Each cost dated too, so the weighing snapshot can count only what was spent before it.
    const dated: { date: Date; amount: number }[] = [];
    const add = (section: Section, label: string, amount: Prisma.Decimal, date: Date) => {
        if (amount.isZero()) return;
        dated.push({ date, amount: amount.toNumber() });
        const key = `${section}:${label}`;
        const l = lines.get(key) ?? { section, label, amount: 0 };
        l.amount = n(D(l.amount).plus(amount));
        lines.set(key, l);
    };
    const boughtOnBatch = new Set(chicks.map((c) => c.item_id));
    // Chicks at landed cost: their share of the purchase's charges (transport) is the batch's too.
    const ratios = await chargeRatios(chicks.map((c) => c.purchase_id));
    for (const c of chicks) add("CHICKS", "Chicks", landedTotal(c, ratios), c.purchase.purchase_date);
    const avg = await getItemAvgCosts([...new Set(consumed.map((c) => c.item_id))]);
    const feed: { date: Date; kg: number | null; house_id: string }[] = [];
    for (const c of consumed) {
        const cat = c.item.category;
        if (cat === "FEED") {
            const perKg = kgPerBaseUnit(c.item.unit, c.item.itemUnits);
            feed.push({ date: c.date, kg: perKg === null ? null : c.base_quantity.toNumber() * perKg, house_id: c.house_id });
        }
        const cost = avg.get(c.item_id);
        if (!cost || boughtOnBatch.has(c.item_id) || isNonDepleting(cat)) continue;
        const value = c.base_quantity.times(cost);
        if (cat === "FEED") add("FEED", c.item.name, value, c.date);
        else if (HEALTH.has(cat)) add("HEALTH", catLabel.get(cat) ?? cat, value, c.date);
        else add("SUPPLIES", catLabel.get(cat) ?? cat, value, c.date);
    }
    for (const e of direct) add("DIRECT", expLabel.get(e.category) ?? e.category, e.amount, e.date);
    // Worked out at batch close, so a running batch has none yet.
    for (const d of depreciation) add("DEPRECIATION", "Equipment depreciation", d.amount, d.computed_at);
    const costLines = [...lines.values()].sort((a, b) => b.amount - a.amount);
    const costs = costLines.reduce((s, l) => s.plus(l.amount), D(0));

    // ── shared costs ──
    let sharedTotal = 0;
    const sharedByCategory = new Map<string, number>();
    const sharedByMonth: { month: string; amount: number }[] = [];
    for (const m of shared) {
        const mine = m.batches.find((b) => b.batch_id === batchId);
        if (!mine || m.total === 0) continue;
        sharedTotal += mine.share;
        sharedByMonth.push({ month: m.month, amount: mine.share });
        for (const e of m.expenses)
            sharedByCategory.set(
                e.label,
                (sharedByCategory.get(e.label) ?? 0) + (e.amount * mine.share) / m.total,
            );
    }

    // ── result ──
    const gross = sales.reduce((s, x) => s.plus(x.total_amount), D(0));
    const discounts = sales.reduce((s, x) => s.plus(x.discount_amount), D(0));
    const birdRevenue = gross.minus(discounts);
    const other = D(otherSales._sum.total).minus(D(otherSales._sum.returned_total));
    const revenue = birdRevenue.plus(other);
    const soldCost = D(otherSalesCost._sum.cost_total);
    const contribution = revenue.minus(costs).minus(soldCost);
    const net = contribution.minus(sharedTotal);
    const due = sales.reduce((s, x) => s.plus(x.due_amount), D(0)).minus(D(paid._sum.amount));

    // ── per-unit ──
    const placed = batch.initial_chick_count;
    const diedN = died._sum.count_died ?? 0;
    const sold = sales.reduce((s, x) => s + x.birds_count, 0);
    const live = batch.houseBalances.reduce((s, b) => s + b.quantity, 0);
    const kgSold = sales.reduce((s, x) => s + x.net_weight.toNumber(), 0);
    const end = batch.actual_end_date ?? new Date();
    const snapshot = batchSnapshots({
        starting_date: batch.starting_date,
        end_date: end,
        placed,
        live,
        moves: moves.map((m) => ({
            date: m.occurred_at,
            from: m.from_house_id,
            to: m.to_house_id,
            qty: m.quantity,
            reason: m.reason,
            baseline: m.weight_baseline,
        })),
        deaths: deaths.map((d) => ({ date: d.date, house_id: d.house_id, count: d.count_died })),
        sales: sales.map((x) => ({
            date: x.sale_date,
            birds: x.birds_count,
            kg: x.net_weight.toNumber(),
            houses: x.houses.map((h) => ({ house_id: h.house_id, birds: h.birds_count })),
        })),
        feed,
        costs: dated,
        shared: sharedByMonth,
        weighings: weighings.map((w) => ({ date: w.date, house_id: w.house_id, grams: w.average_wt_grams.toNumber() })),
    });
    const feedKg = feed.some((f) => f.kg === null) ? null : feed.reduce((s, f) => s + f.kg!, 0);
    const totalCost = costs.plus(sharedTotal);

    return {
        batch: {
            id: batch.id,
            batch_code: batch.batch_code,
            breed: batch.breed,
            status: batch.status,
            starting_date: batch.starting_date,
            actual_end_date: batch.actual_end_date,
            expected_selling_date: batch.expected_selling_date,
            age_days: cycleDay(batch.starting_date, end),
        },
        revenue: {
            gross: n(gross),
            discounts: n(discounts),
            other_sales: n(other),
            net: n(revenue),
        },
        cost_lines: costLines,
        costs: n(costs),
        /** Purchase cost of the stock sold on other sales; already taken off `contribution` and `net_profit`. */
        other_sales_cost: n(soldCost),
        contribution: n(contribution),
        shared_costs: {
            total: n(sharedTotal),
            by_category: [...sharedByCategory.entries()]
                .map(([label, amount]) => ({ label, amount: n(amount) }))
                .sort((a, b) => b.amount - a.amount),
        },
        net_profit: n(net),
        margin: revenue.isZero() ? null : Number(net.dividedBy(revenue).toFixed(4)),
        birds: { placed, died: diedN, sold, live, mortality_rate: placed > 0 ? diedN / placed : 0 },
        kg: {
            sold: Number(kgSold.toFixed(2)),
            /** All feed so far; null when some has no kg conversion. */
            feed: feedKg === null ? null : Number(feedKg.toFixed(2)),
        },
        per_unit: {
            cost_per_bird: placed > 0 ? n(totalCost.dividedBy(placed)) : null,
            cost_per_kg: snapshot.current?.cost_per_kg ?? null,
            profit_per_bird: sold > 0 ? n(net.dividedBy(sold)) : null,
            avg_price_per_kg: kgSold > 0 ? n(birdRevenue.dividedBy(kgSold)) : null,
            fcr: snapshot.current?.fcr ?? null,
        },
        /** FCR, cost per kg and weight at each weighing, and the batch's current figures (lib/batch-snapshot). */
        snapshot,
        money: { received: n(D(paid._sum.amount)), due: n(due.isNegative() ? 0 : due) },
    };
}

export type BatchStatement = Awaited<ReturnType<typeof statementFor>>;

export const BatchPnlService = {
    async statement(batchId: string) {
        return statementFor(batchId, await SharedCostService.byMonth());
    },

    /** These batches' statements, sharing one read of the farm-wide costs.
     * ponytail: ~12 queries per batch; fine for a farm's dozens, batch the reads if it reaches hundreds. */
    async many(ids: string[]) {
        const shared = await SharedCostService.byMonth();
        return Promise.all(ids.map((id) => statementFor(id, shared)));
    },

    /** Every batch's statement, newest first -- for the comparison table and chart. */
    async all() {
        const [shared, batches] = await Promise.all([
            SharedCostService.byMonth(),
            prisma.batches.findMany({ select: { id: true }, orderBy: { starting_date: "desc" } }),
        ]);
        return Promise.all(batches.map((b) => statementFor(b.id, shared)));
    },
};

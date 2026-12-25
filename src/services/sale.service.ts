import prisma from "@lib/db";
import { assertBatchOpen } from "@lib/batch-guards";
import { audit } from "@lib/audit";
import { recordPaidAtCreate, requirePaidInstrument } from "@lib/paid-at-create";
import { Prisma } from "../../prisma/generated/prisma/client";
import { AppError } from "@lib/app-error";
import { handlePrismaWriteError } from "@lib/prisma-errors";
import { findByClientKey } from "@lib/client-key";
import { toSkipTake, buildMeta } from "@lib/pagination";
import { toBaseQuantity } from "@lib/unit-conversion";
import { getItemLocationBalance } from "@lib/stock-balance";
import { StockLedgerService } from "@services/stock-ledger.service";
import { isNonDepleting } from "@lib/coded-stock";
import { computeDiscount } from "@lib/discount";
import { saleMoney, moneyFields } from "@lib/sale-money";
import { stockLineCost } from "@lib/sale-cost";
import { SaleScanService, soldBottles } from "@services/sale-scan.service";
import { lockCustomer, recordAdvanceIn, useAdvanceOnSale } from "@services/customer-payment.service";
import { lockBills } from "@services/supplier-payment.service";
import type {
    CreateSaleInput,
    ListSalesQuery,
    SalesSummaryQuery,
    SellableQuery,
    SetSalePricesInput,
} from "@validators/sale.validator";

/**
 * Price-later sales (docs/superpowers/specs/2026-12-25-price-later-sales-design.md). A line saved without a price
 * is stored at unit_price 0 -- a real price is always positive, so 0 can only mean "not priced yet". These are the
 * only places that rely on it.
 */
export const PRICE_PENDING = { status: "ACTIVE", items: { some: { unit_price: 0 } } } satisfies Prisma.SaleWhereInput;
export const isPricePending = (s: { status: string; items: { unit_price: Prisma.Decimal }[] }) =>
    s.status === "ACTIVE" && s.items.some((l) => l.unit_price.isZero());

/** Why a sale with unpriced lines can't be saved this way, or nothing. */
export function priceLaterRefusal(d: { customer_id?: string | undefined; discount_type?: string | undefined }) {
    if (d.customer_id === undefined)
        return AppError.badRequest("Choose the customer: a sale priced later is owed by someone", {
            fields: { customer_id: "Choose the customer" },
        });
    if (d.discount_type !== undefined)
        return AppError.badRequest("Add the bill discount when you set the prices", {
            fields: { discount_value: "Add it when you set the prices" },
        });
    return null;
}

const include = { items: { include: { item: true } }, customer: true } as const;
type SaleWithItems = Prisma.SaleGetPayload<{ include: typeof include }>;

/** One line's total: quantity times unit price, less the line's own discount, to the cent. Shared with the
 * counter sale, which needs each sale's subtotal before it splits a bill discount between sales. */
export function lineTotal(
    line: {
        quantity: number;
        unit_price: number;
        discount_type?: "FLAT" | "PERCENT" | undefined;
        discount_value?: number | undefined;
    },
    label: string,
): Prisma.Decimal {
    const gross = new Prisma.Decimal(line.quantity).times(line.unit_price);
    const off = computeDiscount(gross, line.discount_type, line.discount_value, label);
    return gross.minus(off).toDecimalPlaces(2);
}

/** Every line must be an item of the sale's kind, and each kind brings its own rules: QR lines are whole bottles
 * that exist sealed (they leave stock later, one scan at a time), bought stock needs a warehouse and units. */
async function checkKind(tx: Prisma.TransactionClient, data: CreateSaleInput) {
    const found = await tx.item.findMany({
        where: { id: { in: data.items.map((line) => line.item_id) } },
        select: {
            id: true,
            name: true,
            category: true,
            unit: true,
            is_unit_tracked: true,
            is_farm_made: true,
            itemUnits: { select: { unit: true } },
        },
    });
    const byId = new Map(found.map((item) => [item.id, item]));
    const bottles = new Map<string, number>();
    for (const line of data.items) {
        const item = byId.get(line.item_id);
        if (!item) throw AppError.badRequest("item_id does not reference an existing record");
        const fits =
            data.kind === "CODED"
                ? item.is_unit_tracked
                : data.kind === "FARM_MADE"
                  ? item.is_farm_made
                  : !item.is_unit_tracked && !item.is_farm_made;
        if (!fits)
            throw AppError.badRequest(
                `${item.name} can't be sold on a ${KIND_WORDS[data.kind]} sale`,
            );
        if (data.kind === "CODED") {
            if (isNonDepleting(item.category))
                throw AppError.badRequest("Equipment can't be sold yet");
            if (!Number.isInteger(line.quantity))
                throw AppError.badRequest(`${item.name}: sell whole packs`);
            // The unit only names the pack, but it must be one the item comes in.
            if (
                line.unit !== undefined &&
                line.unit !== item.unit &&
                !item.itemUnits.some((u) => u.unit === line.unit)
            )
                throw AppError.badRequest(
                    `${item.name} doesn't come in ${line.unit.toLowerCase()}`,
                );
            bottles.set(item.id, (bottles.get(item.id) ?? 0) + line.quantity);
        } else if (line.unit === undefined) {
            throw AppError.badRequest(`${item.name}: choose a unit`);
        }
    }
    if (data.kind === "STOCK" && data.warehouse_id === undefined)
        throw AppError.badRequest("Choose the warehouse the stock comes from");
    // ponytail: a soft check -- two QR sales can both pass and then compete for the same bottles; whoever scans
    // first wins. Fine at this farm's volume; reserve bottles per sale if it ever bites.
    for (const [item_id, wanted] of bottles) {
        const sealed = await tx.stockUnit.count({
            where: { status: "BOUND", purchase_item: { item_id } },
        });
        if (sealed < wanted)
            throw AppError.conflict(
                `Only ${sealed} sealed ${byId.get(item_id)!.name} packs are in stock`,
            );
    }
}

const KIND_WORDS = { CODED: "QR items", STOCK: "bought stock", FARM_MADE: "farm-made" } as const;

function buildWhere(query: SalesSummaryQuery) {
    return {
        ...(query.customer_id !== undefined && { customer_id: query.customer_id }),
        ...((query.date_from !== undefined || query.date_to !== undefined) && {
            sale_date: {
                ...(query.date_from !== undefined && { gte: query.date_from }),
                ...(query.date_to !== undefined && { lte: query.date_to }),
            },
        }),
        ...(query.item_category !== undefined && {
            items: { some: { item: { category: query.item_category } } },
        }),
        ...(query.kind !== undefined && { kind: query.kind }),
    };
}

/** The list's `where`: the shared filters plus `status`. CANCELLED and WAITING_SCAN are a column and the scan
 * screen's own list; the money statuses need each sale's true paid and due (not columns), so the matching ids
 * are worked out first and the page is cut from them.
 * ponytail: UNPAID / PART_PAID / PAID read every ACTIVE sale matching the other filters and WAITING_SCAN every QR
 * sale (same ceiling as SaleScanService.waiting) -- fine into the thousands of sales; move the money math into
 * SQL, or store a status column, if the list ever slows down. */
async function listWhere(query: ListSalesQuery): Promise<Prisma.SaleWhereInput> {
    const where = buildWhere(query);
    const { status } = query;
    if (status === undefined) return where;
    if (status === "CANCELLED") return { ...where, status: "CANCELLED" };
    if (status === "PRICE_PENDING") return { AND: [where, PRICE_PENDING] };
    if (status === "WAITING_SCAN") {
        const waiting = await SaleScanService.waiting();
        return { ...where, id: { in: waiting.map((s) => s.id) } };
    }
    // A sale waiting for its price owes an amount nobody knows yet: none of paid / part paid / unpaid.
    const open = await prisma.sale.findMany({
        where: { ...where, status: "ACTIVE", NOT: { items: { some: { unit_price: 0 } } } },
        select: { id: true, total: true, returned_total: true },
    });
    const money = await saleMoney(
        prisma,
        open.map((s) => s.id),
    );
    const matching = open.filter((s) => {
        // Returned in full: it owes nothing, but is neither paid nor unpaid.
        if (s.returned_total.greaterThanOrEqualTo(s.total)) return false;
        const { paid, due } = money.get(s.id)!;
        const state = due.lessThanOrEqualTo(0)
            ? "PAID"
            : paid.greaterThan(0)
              ? "PART_PAID"
              : "UNPAID";
        return state === status;
    });
    return { ...where, id: { in: matching.map((s) => s.id) } };
}

/** Bottles scanned out per sale line, one query for a whole page of sales. */
async function scannedByLine(lineIds: string[]) {
    const counts = await prisma.stockUnit.groupBy({
        by: ["sale_item_id"],
        where: { sale_item_id: { in: lineIds } },
        _count: { _all: true },
    });
    return new Map(counts.map((c) => [c.sale_item_id, c._count._all]));
}

// Sale/SaleItem are append-only, same as Purchase/PurchaseItem -- no update, except setPrices filling in the
// lines saved without a price.
export const SaleService = {
    async getAll(query: ListSalesQuery) {
        const where = await listWhere(query);
        const [sales, total] = await Promise.all([
            prisma.sale.findMany({
                where,
                include,
                orderBy: { created_at: "desc" },
                ...toSkipTake(query),
            }),
            prisma.sale.count({ where }),
        ]);
        const [scanned, paid] = await Promise.all([
            scannedByLine(sales.flatMap((s) => s.items.map((l) => l.id))),
            saleMoney(
                prisma,
                sales.map((s) => s.id),
            ),
        ]);
        return {
            sales: sales.map((s) => ({
                ...s,
                ...moneyFields(paid, s.id),
                price_pending: isPricePending(s),
                // QR sales only: how many bottles the sale needs and how many have been scanned out so far.
                scan:
                    s.kind === "CODED"
                        ? {
                              // Less what came back on returns.
                              needed: s.items.reduce(
                                  (sum, l) =>
                                      sum + l.quantity.minus(l.returned_quantity).toNumber(),
                                  0,
                              ),
                              scanned: s.items.reduce(
                                  (sum, l) => sum + (scanned.get(l.id) ?? 0),
                                  0,
                              ),
                          }
                        : null,
            })),
            meta: buildMeta(total, query),
        };
    },

    /** Whole-set totals for the Sales KPI row. The list endpoint's `limit` is
     * capped at 100, so these can never be summed client-side from a page of
     * results. Revenue is the sales' totals less what returns credited; total_due
     * nets every SALE payment off the due snapshots, less those credits, and adds
     * back what returns gave back (SALE_REFUND) -- lib/sale-money.ts's formula, summed.
     * Exact only because PaymentService.create refuses to overpay a row, so
     * no row's outstanding can be negative and skew the sum. A cancelled sale is just
     * one returned in full, so it nets to zero with no status filter. */
    async summary(query: SalesSummaryQuery) {
        const where = buildWhere(query);
        // Unfiltered (the common Sales-page load): every SALE payment belongs to some sale, so
        // there is no need to ship every sale id into an IN list.
        const unfiltered = Object.keys(where).length === 0;
        // A sale is costed only when none of its lines has an unknown (null) cost.
        const costed = { AND: [where, { items: { none: { cost_total: null } } }] };
        const [aggregate, ids, costedSales, costedCost, unknown] = await Promise.all([
            prisma.sale.aggregate({
                where,
                _count: { _all: true },
                _sum: { due_amount: true, total: true, returned_total: true },
            }),
            // ponytail: for a filtered summary the id list feeds the payment aggregate so it nets
            // off only its own sales. Swap for a raw JOIN if a filter ever matches thousands.
            unfiltered ? [] : prisma.sale.findMany({ where, select: { id: true } }),
            prisma.sale.aggregate({ where: costed, _sum: { total: true, returned_total: true } }),
            prisma.saleItem.aggregate({ where: { sale: costed }, _sum: { cost_total: true } }),
            prisma.sale.count({ where: { AND: [where, { items: { some: { cost_total: null } } }] } }),
        ]);
        const payments = await prisma.payment.groupBy({
            by: ["ref_type"],
            where: {
                ref_type: { in: ["SALE", "SALE_REFUND"] },
                ...(!unfiltered && { ref_id: { in: ids.map((row) => row.id) } }),
            },
            _sum: { amount: true },
        });
        const zero = new Prisma.Decimal(0);
        const sumOf = (t: string) => payments.find((p) => p.ref_type === t)?._sum.amount ?? zero;
        const paid = sumOf("SALE").minus(sumOf("SALE_REFUND"));
        const revenue = (aggregate._sum.total ?? zero).minus(aggregate._sum.returned_total ?? zero);
        const due = (aggregate._sum.due_amount ?? zero)
            .minus(aggregate._sum.returned_total ?? zero)
            .minus(paid);
        return {
            count: aggregate._count._all,
            total_revenue: revenue.toString(),
            total_due: due.toString(),
            // Over the fully costed sales only: their revenue (net of discounts and returns) less cost_known
            // (a return takes its stock's cost back off the line) is gross_profit.
            cost_known: (costedCost._sum.cost_total ?? zero).toFixed(2),
            gross_profit: (costedSales._sum.total ?? zero)
                .minus(costedSales._sum.returned_total ?? zero)
                .minus(costedCost._sum.cost_total ?? 0)
                .toFixed(2),
            cost_unknown_count: unknown,
        };
    },

    async getById(id: string) {
        const sale = await prisma.sale.findUnique({
            where: { id },
            include: { ...include, warehouse: { select: { id: true, name: true } } },
        });
        if (!sale) throw AppError.notFound("Sale");
        const lineIds = sale.items.map((l) => l.id);
        const [scanned, paid, payments, returns] = await Promise.all([
            scannedByLine(lineIds),
            saleMoney(prisma, [id]),
            // Money in (SALE) and money given back (SALE_REFUND), oldest first.
            prisma.payment.findMany({
                where: { ref_type: { in: ["SALE", "SALE_REFUND"] }, ref_id: id },
                include: {
                    to_instrument: { select: { label: true } },
                    from_instrument: { select: { label: true } },
                },
                orderBy: [{ payment_date: "asc" }, { created_at: "asc" }],
            }),
            prisma.saleReturn.findMany({
                where: { sale_id: id },
                include: { items: true, advance_payment: { select: { instrument_id: true } } },
                orderBy: { created_at: "asc" },
            }),
        ]);
        // A return kept as the customer's advance writes a SALE_REFUND for the amount, but the cash never left:
        // it is given back and received again as advance. Find that leg (same day, same amount, same account) so
        // the history can leave it out; the return line already says "kept as advance".
        const keptLegs = new Set<string>();
        for (const r of returns) {
            if (!r.advance_payment) continue;
            const leg = payments.find(
                (p) =>
                    p.ref_type === "SALE_REFUND" &&
                    !keptLegs.has(p.id) &&
                    p.payment_date.getTime() === r.return_date.getTime() &&
                    p.amount.equals(r.to_advance) &&
                    p.from_instrument_id === r.advance_payment!.instrument_id,
            );
            if (leg) keptLegs.add(leg.id);
        }
        return {
            ...sale,
            ...moneyFields(paid, id),
            price_pending: isPricePending(sale),
            items: sale.items.map((l) => ({
                ...l,
                scanned: scanned.get(l.id) ?? 0,
                price_pending: sale.status === "ACTIVE" && l.unit_price.isZero(),
            })),
            bottles: sale.kind === "CODED" ? await soldBottles(lineIds) : [],
            payments: payments.map((p) => ({
                id: p.id,
                date: p.payment_date,
                amount: p.amount.toFixed(2),
                direction: p.direction,
                // The farm's own account, on the side the money moved.
                account:
                    (p.direction === "OUTGOING" ? p.from_instrument : p.to_instrument)?.label ??
                    null,
                transaction_ref: p.transaction_ref,
                note: p.note,
                kept_as_advance: keptLegs.has(p.id),
            })),
            returns: returns.map((r, i) => ({
                id: r.id,
                date: r.return_date,
                reason: r.reason,
                credit: r.credit.toFixed(2),
                refund: r.refund.toFixed(2),
                to_advance: r.to_advance.toFixed(2),
                // A cancel is a return of everything left, and nothing can come back after it: the last one.
                cancel: sale.status === "CANCELLED" && i === returns.length - 1,
                items: r.items.map((it) => ({
                    sale_item_id: it.sale_item_id,
                    quantity: it.quantity.toString(),
                    credit: it.credit.toFixed(2),
                })),
            })),
        };
    },

    /** For the Record sale form: sealed bottles per sellable QR item (equipment excluded), or each bought-stock
     *  item's balance in one warehouse, in its base unit. Items with nothing to sell are left out. */
    async sellable(
        query: SellableQuery,
    ): Promise<{ item_id: string; available: number | string }[]> {
        if (query.kind === "CODED") {
            const units = await prisma.stockUnit.findMany({
                where: { status: "BOUND", purchase_item: { item: { is_unit_tracked: true } } },
                select: {
                    purchase_item: {
                        select: { item_id: true, item: { select: { category: true } } },
                    },
                },
            });
            const counts = new Map<string, number>();
            for (const u of units) {
                if (!u.purchase_item || isNonDepleting(u.purchase_item.item.category)) continue;
                counts.set(u.purchase_item.item_id, (counts.get(u.purchase_item.item_id) ?? 0) + 1);
            }
            return [...counts].map(([item_id, available]) => ({ item_id, available }));
        }
        const rows = await prisma.stockLedger.groupBy({
            by: ["item_id", "direction"],
            where: {
                location_type: "WAREHOUSE",
                location_id: query.warehouse_id!,
                item: { is_unit_tracked: false, is_farm_made: false },
            },
            _sum: { quantity: true },
        });
        const balance = new Map<string, Prisma.Decimal>();
        for (const r of rows) {
            const q = r._sum.quantity ?? new Prisma.Decimal(0);
            const prev = balance.get(r.item_id) ?? new Prisma.Decimal(0);
            balance.set(r.item_id, r.direction === "IN" ? prev.plus(q) : prev.minus(q));
        }
        return [...balance]
            .filter(([, b]) => b.greaterThan(0))
            .map(([item_id, b]) => ({ item_id, available: b.toString() }));
    },

    /** Posts a StockLedger OUT per line from the chosen warehouse, in the sale's own transaction (STOCK sales
     * only). Lines of the same item are checked together so two half-lines can't each pass and overdraw.
     * Returns each line's quantity in the item's base unit, in the order of `data.items`. */
    async deductStock(tx: Prisma.TransactionClient, sale_id: string, data: CreateSaleInput) {
        const needed = new Map<string, Prisma.Decimal>();
        const lineBase: Prisma.Decimal[] = [];
        for (const line of data.items) {
            const base = await toBaseQuantity(
                tx,
                line.item_id,
                line.unit!,
                line.quantity,
                "SALE",
            );
            lineBase.push(base);
            needed.set(
                line.item_id,
                (needed.get(line.item_id) ?? new Prisma.Decimal(0)).plus(base),
            );
        }
        const warehouse_id = data.warehouse_id!;
        for (const [item_id, quantity] of needed) {
            const available = await getItemLocationBalance(tx, item_id, "WAREHOUSE", warehouse_id);
            if (available.lessThan(quantity)) {
                throw AppError.conflict(
                    `Only ${available.toString()} of this item is in stock at that warehouse`,
                );
            }
            await StockLedgerService.record(tx, {
                item_id,
                quantity,
                direction: "OUT",
                reason: "SALE",
                ref_type: "SALE",
                ref_id: sale_id,
                location_type: "WAREHOUSE",
                location_id: warehouse_id,
            });
        }
        return lineBase;
    },

    /** The whole sale -- checks, rows, stock, payment, audit -- inside the caller's transaction, so a caller can
     * save several sales (and other writes) all-or-nothing. `create` wraps it in its own. */
    async createIn(tx: Prisma.TransactionClient, data: CreateSaleInput): Promise<SaleWithItems> {
        // Unpriced lines ("price later") count as 0 until the sale is priced.
        const pending = data.items.some((item) => item.unit_price === undefined);
        if (pending) {
            const refusal = priceLaterRefusal(data);
            if (refusal) throw refusal;
        }
        // Same order as purchases: each line net of its own discount, then the whole-sale discount on their sum.
        const itemsWithTotals = data.items.map((item, i) => ({
            ...item,
            unit_price: item.unit_price ?? 0,
            total_price: lineTotal({ ...item, unit_price: item.unit_price ?? 0 }, `Line ${i + 1}`),
        }));
        const subtotal = itemsWithTotals.reduce(
            (sum, item) => sum.plus(item.total_price),
            new Prisma.Decimal(0),
        );
        // Rounded to the cents the column stores, so a "paid in full" amount never reads as over the total.
        const total = subtotal
            .minus(computeDiscount(subtotal, data.discount_type, data.discount_value, "Sale"))
            .toDecimalPlaces(2);
        const paid_amount = new Prisma.Decimal(data.paid_amount);
        // Money with a price-later sale is the customer's advance, not a payment on an unknown total.
        if (!pending && total.minus(paid_amount).isNegative()) {
            throw AppError.badRequest("paid_amount cannot exceed the sale total");
        }
        requirePaidInstrument(
            paid_amount,
            data.paid_to_instrument_id,
            "paid_to_instrument_id",
            "SALE",
        );

        if (data.batch_id !== undefined) await assertBatchOpen(tx, data.batch_id);
        await checkKind(tx, data);
        const sale = await tx.sale.create({
            data: {
                sale_date: data.sale_date,
                total,
                // Stored as "nothing paid yet": what was paid at creation is a Payment against an
                // account (below), so the books and the cash position both see it.
                paid_amount: new Prisma.Decimal(0),
                due_amount: total,
                recorded_by_id: data.recorded_by_id,
                kind: data.kind,
                ...(data.client_key !== undefined && { client_key: data.client_key }),
                ...(data.kind === "STOCK" && { warehouse_id: data.warehouse_id! }),
                ...(data.discount_type !== undefined && {
                    discount_type: data.discount_type,
                    discount_value: data.discount_value!,
                }),
                ...(data.customer_id !== undefined && { customer_id: data.customer_id }),
                ...(data.batch_id !== undefined && { batch_id: data.batch_id }),
            },
        });

        // What each line's stock cost, for farm profit: bought stock at its landed average (null = the item
        // was never bought, so unknown), farm-made nothing, and QR bottles start at nothing and add their
        // own cost as each is scanned out.
        let costs: (Prisma.Decimal | null)[] = data.items.map(() => new Prisma.Decimal(0));
        if (data.kind === "STOCK") {
            const base = await SaleService.deductStock(tx, sale.id, data);
            costs = await Promise.all(
                base.map((qty, i) => stockLineCost(data.items[i]!.item_id, qty)),
            );
        }

        await tx.saleItem.createMany({
            data: itemsWithTotals.map((item, i) => ({
                sale_id: sale.id,
                item_id: item.item_id,
                quantity: item.quantity,
                unit: item.unit ?? null,
                unit_price: item.unit_price,
                ...(item.discount_type !== undefined && {
                    discount_type: item.discount_type,
                    discount_value: item.discount_value!,
                }),
                total_price: item.total_price,
                cost_total: costs[i] ?? null,
            })),
        });

        if (pending)
            await recordAdvanceIn(tx, {
                customer_id: data.customer_id!,
                amount: paid_amount,
                instrument_id: data.paid_to_instrument_id!,
                date: data.payment_date ?? data.sale_date,
                actor_id: data.recorded_by_id,
                note: data.payment_note ?? "Advance with a sale priced later",
                transaction_ref: data.payment_transaction_ref,
            });
        else await recordPaidAtCreate(tx, {
            ref_type: "SALE",
            ref_id: sale.id,
            amount: paid_amount,
            instrument_id: data.paid_to_instrument_id,
            date: data.payment_date ?? data.sale_date,
            actor_id: data.recorded_by_id,
            transaction_ref: data.payment_transaction_ref,
            note: data.payment_note,
        });

        await audit(tx, {
            table: "Sale",
            record_id: sale.id,
            action: "CREATE",
            actor_id: data.recorded_by_id,
            note: "Sale recorded",
            after: {
                total: total.toString(),
                paid_at_create: paid_amount.toString(),
                ...(pending && { price_pending: true }),
                lines: data.items.length,
                ...(data.customer_id !== undefined && { customer_id: data.customer_id }),
            },
        });

        return tx.sale.findUniqueOrThrow({ where: { id: sale.id }, include });
    },

    /** Price a price-later sale: every unpriced line at once (plus the bill discount), totals worked out again,
     *  then the customer's advance used on it. `own` limits it to sales that person recorded (the manager's phone). */
    async setPrices(id: string, input: SetSalePricesInput, actor_id: string, own?: string) {
        const used = await prisma.$transaction(async (tx) => {
            const head = await tx.sale.findFirst({
                where: { id, ...(own !== undefined && { recorded_by_id: own }) },
                select: { customer_id: true },
            });
            if (!head) throw AppError.notFound("Sale");
            // Customer lock before the sale's, like every customer-money write.
            if (head.customer_id) await lockCustomer(tx, head.customer_id);
            await lockBills(tx, [id]);
            const sale = await tx.sale.findUniqueOrThrow({
                where: { id },
                include: { items: { include: { item: { select: { name: true } } } } },
            });
            if (sale.status === "CANCELLED") throw AppError.conflict("This sale is cancelled");
            const unpriced = sale.items.filter((l) => l.unit_price.isZero());
            if (unpriced.length === 0) throw AppError.conflict("This sale already has its prices");
            if (sale.batch_id) await assertBatchOpen(tx, sale.batch_id);
            const asked = new Map(input.lines.map((l) => [l.id, l]));
            for (const l of input.lines)
                if (!unpriced.some((u) => u.id === l.id))
                    throw AppError.badRequest("Only the lines waiting for a price can be priced here");
            const missing = unpriced.filter((l) => !asked.has(l.id));
            if (missing.length)
                throw AppError.badRequest(`Set a price for ${missing.map((l) => l.item.name).join(", ")}`);

            const lines = sale.items.map((l, i) => {
                const a = asked.get(l.id);
                if (!a) return { id: l.id, total_price: l.total_price, changed: false as const };
                const total_price = lineTotal(
                    { quantity: l.quantity.toNumber(), ...a },
                    `${l.item.name} (line ${i + 1})`,
                );
                return { id: l.id, total_price, changed: true as const, a };
            });
            for (const l of lines)
                if (l.changed)
                    await tx.saleItem.update({
                        where: { id: l.id },
                        data: {
                            unit_price: l.a.unit_price,
                            discount_type: l.a.discount_type ?? null,
                            discount_value: l.a.discount_value ?? null,
                            total_price: l.total_price,
                        },
                    });
            const subtotal = lines.reduce((sum, l) => sum.plus(l.total_price), new Prisma.Decimal(0));
            const total = subtotal
                .minus(computeDiscount(subtotal, input.discount_type, input.discount_value, "Sale"))
                .toDecimalPlaces(2);
            await tx.sale.update({
                where: { id },
                data: {
                    total,
                    due_amount: total.minus(sale.paid_amount),
                    discount_type: input.discount_type ?? null,
                    discount_value: input.discount_value ?? null,
                },
            });
            const due = (await saleMoney(tx, [id])).get(id)!.due;
            const used = head.customer_id ? await useAdvanceOnSale(tx, head.customer_id, id, due) : new Prisma.Decimal(0);
            await audit(tx, {
                table: "Sale",
                record_id: id,
                action: "UPDATE",
                actor_id,
                note: "Prices set",
                before: { total: sale.total.toString(), unpriced: unpriced.length },
                after: { total: total.toString(), advance_used: used.toFixed(2) },
            });
            return used;
        });
        return { sale: await SaleService.getById(id), advance_used: used.toFixed(2) };
    },

    async create(data: CreateSaleInput) {
        const save = () => prisma.$transaction((tx) => SaleService.createIn(tx, data));
        const { client_key } = data;
        try {
            return client_key === undefined
                ? await save()
                : await findByClientKey(
                      () => prisma.sale.findUnique({ where: { client_key }, include }),
                      save,
                  );
        } catch (err) {
            return handlePrismaWriteError(err);
        }
    },
};

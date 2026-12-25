import prisma from "@lib/db";
import { AppError } from "@lib/app-error";
import { audit } from "@lib/audit";
import { findByClientKey } from "@lib/client-key";
import { handlePrismaWriteError } from "@lib/prisma-errors";
import { assertBatchOpen } from "@lib/batch-guards";
import { farmDay } from "@lib/farm-day";
import { lockLot } from "@lib/coded-stock";
import { lineCredit } from "@lib/return-math";
import { bottleCost } from "@lib/sale-cost";
import { saleMoney } from "@lib/sale-money";
import { lockCustomer } from "@services/customer-payment.service";
import { writePayment } from "@services/payment.service";
import { StockLedgerService } from "@services/stock-ledger.service";
import { lockBills } from "@services/supplier-payment.service";
import { Prisma } from "../../prisma/generated/prisma/client";
import type { CancelSaleInput, CreateSaleReturnInput } from "@validators/sale-return.validator";

/**
 * Part of a saved sale coming back (docs/superpowers/specs/2026-12-02-regular-sales-cycle-design.md §5). A sale is
 * never edited or deleted: a return puts the stock back where it left from, credits the sale, and settles money
 * already paid beyond what was still owed -- refunded from an account, or kept as the customer's advance.
 */

type Tx = Prisma.TransactionClient;
const D = (v: Prisma.Decimal | number) => new Prisma.Decimal(v);

/** A line's quantity in its item's base unit at today's conversion -- only for an item sold on one sale in several
 * units, whose single OUT row can't be split by quantity alone. Not toBaseQuantity: a deactivated item still comes
 * back. */
async function toBase(tx: Tx, item_id: string, unit: string | null, qty: Prisma.Decimal) {
    const item = await tx.item.findUniqueOrThrow({
        where: { id: item_id },
        select: { unit: true },
    });
    if (unit === null || unit === item.unit) return qty;
    const conversion = await tx.itemUnit.findUnique({ where: { item_id_unit: { item_id, unit } } });
    if (!conversion)
        throw AppError.conflict(
            `This item no longer converts from ${unit} -- add that unit back to the item first`,
        );
    return qty.times(conversion.factor_to_base);
}

/** What a cancel takes back: every line's remainder -- bought and farm-made stock by quantity, QR lines as all the
 * bottles scanned onto them plus every pack not yet scanned. Read under the sale's locks, so it can't move. */
async function remainder(
    tx: Tx,
    items: { id: string; quantity: Prisma.Decimal; returned_quantity: Prisma.Decimal }[],
    kind: string,
) {
    const lines: CreateSaleReturnInput["lines"] = [];
    for (const l of items) {
        const left = l.quantity.minus(l.returned_quantity);
        if (!left.greaterThan(0)) continue;
        if (kind !== "CODED") {
            lines.push({ sale_item_id: l.id, quantity: left.toNumber() });
            continue;
        }
        const bottles = await tx.stockUnit.findMany({
            where: { sale_item_id: l.id },
            select: { id: true },
        });
        lines.push({
            sale_item_id: l.id,
            bottle_ids: bottles.map((b) => b.id),
            unscanned: Math.max(0, left.toNumber() - bottles.length),
        });
    }
    if (!lines.length)
        throw AppError.conflict(
            "Everything on this sale already came back -- there's nothing left to cancel",
        );
    return lines;
}

/** One return, inside the caller's transaction. A cancel is the same thing over every line's remainder (`lines`
 * left out), and the caller then closes the sale. */
async function returnInTx(
    tx: Tx,
    sale_id: string,
    input: Omit<CreateSaleReturnInput, "lines"> & { lines?: CreateSaleReturnInput["lines"] },
    actor_id: string,
    cancel: boolean,
) {
    // Only what can't change is read before the locks (who it belongs to, its kind, its line ids); the lines'
    // costs and returned quantities are read after them, so a scan that committed while this waited is counted.
    const owner = await tx.sale.findUnique({
        where: { id: sale_id },
        select: { customer_id: true, kind: true, items: { select: { id: true } } },
    });
    if (!owner) throw AppError.notFound("Sale");
    // Customer lock before the sale's, like every customer-money write.
    if (owner.customer_id) await lockCustomer(tx, owner.customer_id);
    await lockBills(tx, [sale_id]);
    // A QR line's scan lock: a scan can't take a slot this return is counting.
    if (owner.kind === "CODED")
        await lockBills(
            tx,
            cancel ? owner.items.map((l) => l.id) : input.lines!.map((l) => l.sale_item_id),
        );

    const sale = await tx.sale.findUniqueOrThrow({
        where: { id: sale_id },
        include: { items: true },
    });
    if (sale.status === "CANCELLED")
        throw AppError.conflict("This sale is cancelled -- nothing more can come back");
    // A return gives back what the items sold for: unknown until the sale is priced. Cancelling is still fine.
    if (!cancel && sale.items.some((l) => l.unit_price.isZero()))
        throw AppError.conflict("Set this sale's prices first -- a return gives back what the items sold for");
    // Farm days, so a sale entered with a time and a return dated that day still agree.
    if (farmDay(input.return_date) < farmDay(sale.sale_date))
        throw AppError.badRequest("A return can't be dated before the sale", {
            fields: { return_date: "Pick the sale's date or a later one" },
        });
    if (farmDay(input.return_date) > farmDay(new Date()))
        throw AppError.badRequest("A return can't be dated in the future", {
            fields: { return_date: "Pick today or an earlier day" },
        });
    if (sale.batch_id) await assertBatchOpen(tx, sale.batch_id);
    const asked = input.lines ?? (await remainder(tx, sale.items, sale.kind));

    const byId = new Map(sale.items.map((l) => [l.id, l]));
    const zero = D(0);
    const planned = [];
    for (const l of asked) {
        const line = byId.get(l.sale_item_id);
        if (!line) throw AppError.badRequest("A line named isn't on this sale");
        const left = line.quantity.minus(line.returned_quantity);
        let qty: Prisma.Decimal;
        let bottles: string[] = [];
        if (sale.kind === "CODED") {
            if (l.quantity !== undefined)
                throw AppError.badRequest(
                    "Pick the bottles that came back, or how many packs not yet scanned to drop",
                );
            bottles = l.bottle_ids ?? [];
            if (bottles.length) {
                const found = await tx.stockUnit.count({
                    where: { id: { in: bottles }, sale_item_id: line.id },
                });
                if (found !== bottles.length)
                    throw AppError.badRequest("A bottle named wasn't sold on this line");
            }
            const unscanned = l.unscanned ?? 0;
            if (unscanned > 0) {
                const scanned = await tx.stockUnit.count({
                    where: { sale_item_id: line.id },
                });
                const notScanned = left.minus(scanned);
                if (D(unscanned).greaterThan(notScanned))
                    throw AppError.conflict(
                        `Only ${notScanned.toString()} packs not yet scanned are left to return`,
                    );
            }
            qty = D(bottles.length + unscanned);
        } else {
            if (l.quantity === undefined || l.bottle_ids?.length || l.unscanned)
                throw AppError.badRequest("Enter how much of this line came back");
            qty = D(l.quantity);
        }
        if (qty.greaterThan(left))
            throw AppError.conflict(`Only ${left.toString()} left to return`);
        planned.push({ line, qty, left, bottles });
    }

    // Credit: each line's share of the total, except the return that empties the sale takes what's left.
    const linesSum = sale.items.reduce((s, l) => s.plus(l.total_price), zero);
    const credits = planned.map((p) =>
        lineCredit({
            lineTotal: p.line.total_price,
            lineQty: p.line.quantity,
            qty: p.qty,
            saleTotal: sale.total,
            linesSum,
        }),
    );
    const backNow = new Map(planned.map((p) => [p.line.id, p.qty]));
    const emptied = sale.items.every((l) =>
        l.returned_quantity.plus(backNow.get(l.id) ?? zero).equals(l.quantity),
    );
    if (emptied) {
        const rest = sale.total.minus(sale.returned_total);
        const others = credits.slice(0, -1).reduce((s, c) => s.plus(c), zero);
        credits[credits.length - 1] = rest.minus(others);
    }
    const credit = credits.reduce((s, c) => s.plus(c), zero);

    // What was still owed before this return; the credit beyond it was paid and goes back.
    const owedBefore = (await saleMoney(tx, [sale_id])).get(sale_id)!.due;
    const excess = Prisma.Decimal.max(0, credit.minus(owedBefore));
    const how = excess.greaterThan(0) ? input.money_back?.how : undefined;
    if (excess.greaterThan(0) && !how)
        throw AppError.badRequest("Say how the money goes back", {
            fields: { money_back: "Refund it, or keep it as the customer's advance" },
        });

    // Keep as advance: cash doesn't move -- given back and received again as advance, on the account the
    // sale's last payment landed in.
    let advanceAccount: string | null = null;
    if (how === "ADVANCE") {
        if (!sale.customer_id)
            throw AppError.badRequest("A sale with no customer can only be refunded");
        const last = await tx.payment.findFirst({
            where: { ref_type: "SALE", ref_id: sale_id, direction: "INCOMING" },
            orderBy: [{ payment_date: "desc" }, { created_at: "desc" }],
            select: { to_instrument_id: true },
        });
        advanceAccount = last?.to_instrument_id ?? null;
        if (!advanceAccount)
            throw AppError.badRequest("Choose Refund and the account the money goes back from");
        const inst = await tx.paymentInstrument.findUnique({
            where: { id: advanceAccount },
            select: { is_active: true },
        });
        if (!inst?.is_active)
            throw AppError.badRequest(
                "The account this sale was paid into is inactive — choose Refund and an active account",
            );
    }

    // Where the stock went, found before anything is written: a return with no OUT row to mirror is refused.
    const stockOut = new Map<string, Prisma.StockLedgerGetPayload<object>>();
    if (sale.kind === "STOCK")
        for (const item_id of new Set(planned.map((p) => p.line.item_id))) {
            const out = await tx.stockLedger.findFirst({
                where: { ref_type: "SALE", ref_id: sale_id, item_id, direction: "OUT" },
            });
            if (!out)
                throw AppError.conflict(
                    "There's no record of this sale's stock leaving the warehouse, so it can't be put back",
                );
            stockOut.set(item_id, out);
        }
    const bottleOut = new Map<string, Prisma.StockLedgerGetPayload<object>>();
    const lots = new Set<string>();
    for (const unit_id of planned.flatMap((p) => p.bottles)) {
        // The latest: a bottle returned and sold again has two.
        const out = await tx.stockLedger.findFirst({
            where: { reason: "SALE", ref_type: "SALE", ref_id: unit_id, direction: "OUT" },
            orderBy: { occurred_at: "desc" },
        });
        if (!out)
            throw AppError.conflict(
                "There's no record of a bottle named leaving stock, so it can't be put back",
            );
        bottleOut.set(unit_id, out);
        const unit = await tx.stockUnit.findUniqueOrThrow({
            where: { id: unit_id },
            select: { purchase_item_id: true },
        });
        if (unit.purchase_item_id) lots.add(unit.purchase_item_id);
    }
    // Lot locks in id order, so two returns can't deadlock.
    for (const lot_id of [...lots].sort()) await lockLot(tx, lot_id);

    // Bought stock back, one IN per item mirroring its one OUT row: that row pro rata by quantity when all
    // the item's lines share a unit (today's conversion is never consulted), else converted line by line.
    // The return that brings the last of an item back takes exactly what's left of the row, and no return
    // ever takes more than that.
    for (const [item_id, out] of stockOut) {
        const lines = sale.items.filter((l) => l.item_id === item_id);
        const back = planned.filter((p) => p.line.item_id === item_id);
        const qtyBack = back.reduce((s, p) => s.plus(p.qty), zero);
        const leftAfter = lines
            .reduce((s, l) => s.plus(l.quantity).minus(l.returned_quantity), zero)
            .minus(qtyBack);
        const already = await tx.stockLedger.aggregate({
            where: { ref_type: "SALE", ref_id: sale_id, item_id, reason: "SALE_RETURN" },
            _sum: { quantity: true },
        });
        const room = out.quantity.minus(already._sum.quantity ?? zero);
        if (!room.greaterThan(0))
            throw AppError.conflict("All the stock this sale took out has already been put back");
        let quantity: Prisma.Decimal;
        if (leftAfter.isZero()) {
            quantity = room;
        } else if (new Set(lines.map((l) => l.unit)).size === 1) {
            const sold = lines.reduce((s, l) => s.plus(l.quantity), zero);
            quantity = out.quantity.times(qtyBack).dividedBy(sold).toDecimalPlaces(4);
        } else {
            quantity = zero;
            for (const p of back)
                quantity = quantity.plus(await toBase(tx, item_id, p.line.unit, p.qty));
        }
        quantity = Prisma.Decimal.min(quantity, room);
        await StockLedgerService.record(tx, {
            item_id,
            quantity,
            direction: "IN",
            reason: "SALE_RETURN",
            ref_type: "SALE",
            ref_id: sale_id,
            ...(out.location_type !== null && { location_type: out.location_type }),
            ...(out.location_id !== null && { location_id: out.location_id }),
        });
    }

    // Stock and cost back, line by line.
    const items = [];
    for (const [i, p] of planned.entries()) {
        const { line, qty, left, bottles } = p;
        let cost_back = zero;
        if (sale.kind === "CODED") {
            for (const unit_id of bottles) {
                const out = bottleOut.get(unit_id)!;
                await StockLedgerService.record(tx, {
                    item_id: out.item_id,
                    quantity: out.quantity,
                    direction: "IN",
                    reason: "SALE_RETURN",
                    ref_type: "SALE",
                    ref_id: unit_id,
                    ...(out.location_type !== null && {
                        location_type: out.location_type,
                    }),
                    ...(out.location_id !== null && { location_id: out.location_id }),
                });
                await tx.stockUnit.update({
                    where: { id: unit_id },
                    data: {
                        status: "BOUND",
                        sale_item_id: null,
                        sold_at: null,
                        sold_by_id: null,
                    },
                });
                cost_back = cost_back.plus(await bottleCost(tx, unit_id));
            }
        } else if (line.cost_total !== null) {
            // Pro rata of what's left of the line's cost; the last of the line takes all of it.
            cost_back = qty.equals(left)
                ? line.cost_total
                : line.cost_total.times(qty).dividedBy(left).toDecimalPlaces(2);
        }
        if (line.cost_total !== null)
            // The last of a line takes all it has left, so it ends at 0 even if a lot's charges changed since the
            // scan; otherwise never more than that.
            cost_back =
                sale.kind === "CODED" && qty.equals(left)
                    ? line.cost_total
                    : Prisma.Decimal.min(cost_back, line.cost_total);
        await tx.saleItem.update({
            where: { id: line.id },
            data: {
                returned_quantity: { increment: qty },
                ...(line.cost_total !== null && { cost_total: { decrement: cost_back } }),
            },
        });
        items.push({
            sale_item_id: line.id,
            quantity: qty,
            credit: credits[i]!,
            cost_back,
            stock_unit_ids: bottles,
        });
    }

    await tx.sale.update({
        where: { id: sale_id },
        data: { returned_total: { increment: credit } },
    });

    // Money back.
    const what = cancel ? "Sale cancelled" : "Sale return";
    const note = `${what}: ${input.reason}`;
    if (how === "REFUND") {
        await writePayment(tx, {
            ref_type: "SALE_REFUND",
            ref_id: sale_id,
            amount: excess.toNumber(),
            payment_date: input.return_date,
            from_instrument_id: (input.money_back as { instrument_id: string }).instrument_id,
            handled_by_id: actor_id,
            note,
        });
    }
    let advance_payment_id: string | null = null;
    if (how === "ADVANCE" && sale.customer_id && advanceAccount) {
        await writePayment(tx, {
            ref_type: "SALE_REFUND",
            ref_id: sale_id,
            amount: excess.toNumber(),
            payment_date: input.return_date,
            from_instrument_id: advanceAccount,
            handled_by_id: actor_id,
            note,
        });
        const shared = {
            direction: "INCOMING" as const,
            amount: excess,
            payment_date: input.return_date,
            note: `Kept as advance from a ${cancel ? "cancelled sale" : "sale return"}: ${input.reason}`,
        };
        const group = await tx.customerPayment.create({
            data: {
                ...shared,
                customer_id: sale.customer_id,
                instrument_id: advanceAccount,
                recorded_by_id: actor_id,
                payments: {
                    create: {
                        ...shared,
                        ref_type: "CUSTOMER_ADVANCE",
                        ref_id: sale.customer_id,
                        to_instrument_id: advanceAccount,
                        handled_by_id: actor_id,
                    },
                },
            },
        });
        advance_payment_id = group.id;
    }

    const saleReturn = await tx.saleReturn.create({
        data: {
            sale_id,
            return_date: input.return_date,
            reason: input.reason,
            credit,
            refund: how === "REFUND" ? excess : zero,
            to_advance: how === "ADVANCE" ? excess : zero,
            recorded_by_id: actor_id,
            advance_payment_id,
            ...(input.client_key !== undefined && { client_key: input.client_key }),
            items: { create: items },
        },
        include: { items: true },
    });
    await audit(tx, {
        table: "SaleReturn",
        record_id: saleReturn.id,
        action: "CREATE",
        actor_id,
        note,
        after: JSON.parse(JSON.stringify(saleReturn)),
    });
    return saleReturn;
}

export const SaleReturnService = {
    async create(sale_id: string, input: CreateSaleReturnInput, actor_id: string) {
        const save = () =>
            prisma.$transaction((tx) => returnInTx(tx, sale_id, input, actor_id, false));
        const { client_key } = input;
        try {
            return client_key === undefined
                ? await save()
                : await findByClientKey(
                      () =>
                          prisma.saleReturn.findUnique({
                              where: { client_key },
                              include: { items: true },
                          }),
                      save,
                  );
        } catch (err) {
            return handlePrismaWriteError(err);
        }
    },

    /** Takes back everything still out on the sale -- a return of every line's remainder -- then closes it. */
    async cancel(sale_id: string, input: CancelSaleInput, actor_id: string) {
        return prisma.$transaction(async (tx) => {
            const saleReturn = await returnInTx(tx, sale_id, input, actor_id, true);
            await tx.sale.update({
                where: { id: sale_id },
                data: {
                    status: "CANCELLED",
                    cancel_reason: input.reason,
                    cancelled_at: new Date(),
                    cancelled_by_id: actor_id,
                },
            });
            await audit(tx, {
                table: "Sale",
                record_id: sale_id,
                action: "UPDATE",
                actor_id,
                note: `Sale cancelled: ${input.reason}`,
                before: { status: "ACTIVE" },
                after: { status: "CANCELLED", sale_return_id: saleReturn.id },
            });
            return saleReturn;
        });
    },
};

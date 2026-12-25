import prisma from "@lib/db";
import { AppError } from "@lib/app-error";
import { audit } from "@lib/audit";
import { findByClientKey } from "@lib/client-key";
import { handlePrismaWriteError } from "@lib/prisma-errors";
import { birdSaleMoney, customerBalances, saleMoney } from "@lib/sale-money";
import { splitOldestFirst } from "@lib/supplier-split";
import { writePayment } from "@services/payment.service";
import { lockBills } from "@services/supplier-payment.service";
import { Prisma } from "../../prisma/generated/prisma/client";
import type {
    OpeningInput,
    ReceiveInput,
    RefundInput,
    Target,
    UseAdvanceInput,
} from "@validators/customer-payment.validator";

/**
 * Money between the farm and a customer: the mirror of supplier-payment.service.ts
 * (docs/superpowers/specs/2026-11-23-supplier-statement-design.md, "The same design fits them later").
 *
 * A CustomerPayment is what was really received (or given back), once. The Payment rows under it say what
 * each part settled -- a sale (SALE), a bird sale (BIRD_SALE), the old balance (CUSTOMER_OPENING) or nothing
 * yet (CUSTOMER_ADVANCE) -- and always add up to it. Every write takes the customer's lock, then its bills'
 * locks in id order, so two at once can't spend one advance or overpay a sale.
 */

type Tx = Prisma.TransactionClient;
type BillType = "SALE" | "BIRD_SALE";
const D = (v: Prisma.Decimal | number | null | undefined) => new Prisma.Decimal(v ?? 0);

export const lockCustomer = (tx: Tx, customer_id: string) =>
    tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"customer:" + customer_id}, 0))`;

/** Received ahead and not used yet, less what the farm gave back. */
async function advanceHeld(tx: Tx, customer_id: string) {
    return (await customerBalances(tx, [customer_id])).get(customer_id)?.advance ?? D(0);
}

async function openingLeft(tx: Tx, customer_id: string, opening_due: Prisma.Decimal) {
    const paid = await tx.payment.aggregate({
        where: { ref_type: "CUSTOMER_OPENING", ref_id: customer_id },
        _sum: { amount: true },
    });
    return opening_due.minus(D(paid._sum.amount));
}

/** The customer's sales and bird sales with something left to pay, oldest first across both. */
async function openBills(tx: Tx, customer_id: string) {
    const where = { customer_id };
    const [sales, birdSales] = await Promise.all([
        tx.sale.findMany({
            where,
            select: {
                id: true,
                sale_date: true,
                created_at: true,
                total: true,
                returned_total: true,
            },
        }),
        tx.birdSale.findMany({
            where,
            select: {
                id: true,
                sale_date: true,
                created_at: true,
                total_amount: true,
                discount_amount: true,
            },
        }),
    ]);
    const [sm, bm] = await Promise.all([
        saleMoney(tx, sales.map((s) => s.id)),
        birdSaleMoney(tx, birdSales.map((s) => s.id)),
    ]);
    return [
        ...sales.map((s) => ({
            id: s.id,
            ref_type: "SALE" as BillType,
            sale_date: s.sale_date,
            created_at: s.created_at,
            // What's left of the sale after its returns, so the bill's total and due agree.
            total: s.total.minus(s.returned_total),
            due: sm.get(s.id)!.due,
        })),
        ...birdSales.map((s) => ({
            id: s.id,
            ref_type: "BIRD_SALE" as BillType,
            sale_date: s.sale_date,
            created_at: s.created_at,
            total: s.total_amount.minus(s.discount_amount),
            due: bm.get(s.id)!.due,
        })),
    ]
        .filter((b) => b.due.greaterThan(0))
        .sort(
            (a, b) =>
                a.sale_date.getTime() - b.sale_date.getTime() ||
                a.created_at.getTime() - b.created_at.getTime(),
        );
}
type Bill = Awaited<ReturnType<typeof openBills>>[number];

/** Locks every open bill, then reads them again -- a payment on a sale itself doesn't take the customer's lock. */
async function lockedOpenBills(tx: Tx, customer_id: string) {
    await lockBills(
        tx,
        (await openBills(tx, customer_id)).map((b) => b.id),
    );
    return openBills(tx, customer_id);
}

async function requireCustomer(tx: Tx, id: string) {
    const customer = await tx.customers.findUnique({ where: { id } });
    if (!customer) throw AppError.notFound("Customer");
    return customer;
}

async function requireActiveAccount(tx: Tx, id: string) {
    const account = await tx.paymentInstrument.findUnique({
        where: { id },
        select: { is_active: true, label: true },
    });
    if (!account) throw AppError.badRequest("The account named does not exist");
    if (!account.is_active)
        throw AppError.badRequest(`${account.label} is inactive -- pick an active account`);
}

type Parts = {
    opening: Prisma.Decimal;
    bills: { id: string; ref_type: BillType; amount: Prisma.Decimal }[];
    advance: Prisma.Decimal;
};

/** Oldest first; the Map puts each bill's table back beside the split, which knows only ids. */
function oldestFirst(amount: Prisma.Decimal, opening_left: Prisma.Decimal, bills: Bill[]): Parts {
    const typeOf = new Map(bills.map((b) => [b.id, b.ref_type]));
    const parts = splitOldestFirst(amount, opening_left, bills);
    return { ...parts, bills: parts.bills.map((b) => ({ ...b, ref_type: typeOf.get(b.id)! })) };
}

/** The parts of a chosen split; refuses anything beyond the amount or what each thing is owed. */
function editedSplit(
    amount: Prisma.Decimal,
    split: Target[],
    opening_left: Prisma.Decimal,
    bills: Bill[],
): Parts {
    const open = new Map(bills.map((b) => [b.id, b]));
    if (new Set(split.map((t) => t.ref_id)).size !== split.length)
        throw AppError.badRequest("A sale is named twice");
    let opening = D(0);
    const parts: Parts["bills"] = [];
    for (const t of split) {
        const part = D(t.amount);
        if (t.ref_type === "CUSTOMER_OPENING") {
            if (part.greaterThan(opening_left))
                throw AppError.badRequest(`Only ${opening_left.toFixed(2)} of the old balance is left`);
            opening = part;
            continue;
        }
        const bill = open.get(t.ref_id!);
        if (!bill || bill.ref_type !== t.ref_type)
            throw AppError.badRequest("A sale named isn't this customer's, or has nothing due");
        if (part.greaterThan(bill.due))
            throw AppError.badRequest(`Only ${bill.due.toFixed(2)} is due on a sale named`);
        parts.push({ id: bill.id, ref_type: bill.ref_type, amount: part });
    }
    const advance = parts.reduce((left, b) => left.minus(b.amount), amount.minus(opening));
    if (advance.isNegative())
        throw AppError.badRequest("The parts add up to more than there is to share out");
    return { opening, bills: parts, advance };
}

/** Re-points advance rows (oldest first) at what they now settle. No cash moves. The caller holds the
 * customer's lock and has checked the amount against the advance and the due. */
async function spendAdvance(
    tx: Tx,
    customer_id: string,
    settles: { ref_type: BillType | "CUSTOMER_OPENING"; ref_id: string },
    amount: Prisma.Decimal,
) {
    const rows = await tx.payment.findMany({
        where: { ref_type: "CUSTOMER_ADVANCE", ref_id: customer_id, direction: "INCOMING" },
        orderBy: [{ payment_date: "asc" }, { created_at: "asc" }],
    });
    let left = amount;
    for (const { id, created_at: _, ...row } of rows) {
        if (!left.greaterThan(0)) break;
        if (row.amount.lessThanOrEqualTo(left)) {
            await tx.payment.update({ where: { id }, data: settles });
            left = left.minus(row.amount);
        } else {
            await tx.payment.update({ where: { id }, data: { amount: row.amount.minus(left) } });
            await tx.payment.create({ data: { ...row, ...settles, amount: left } });
            left = D(0);
        }
    }
}

/** Money taken with a price-later sale: the customer's advance, written exactly as Receive payment writes an
 *  overpayment (one CustomerPayment, one CUSTOMER_ADVANCE row), so the statement, refund and remove all work. */
export async function recordAdvanceIn(
    tx: Tx,
    p: {
        customer_id: string;
        amount: Prisma.Decimal;
        instrument_id: string;
        date: Date;
        actor_id: string;
        note: string;
        transaction_ref?: string | undefined;
    },
) {
    if (!p.amount.greaterThan(0)) return;
    await lockCustomer(tx, p.customer_id);
    await requireActiveAccount(tx, p.instrument_id);
    const extra = { note: p.note, ...(p.transaction_ref !== undefined && { transaction_ref: p.transaction_ref }) };
    const group = await tx.customerPayment.create({
        data: {
            customer_id: p.customer_id,
            direction: "INCOMING",
            amount: p.amount,
            payment_date: p.date,
            instrument_id: p.instrument_id,
            recorded_by_id: p.actor_id,
            ...extra,
        },
    });
    await tx.payment.create({
        data: {
            amount: p.amount,
            payment_date: p.date,
            direction: "INCOMING",
            ref_type: "CUSTOMER_ADVANCE",
            ref_id: p.customer_id,
            to_instrument_id: p.instrument_id,
            handled_by_id: p.actor_id,
            customer_payment_id: group.id,
            ...extra,
        },
    });
}

/** A sale just priced: settle what it owes from the customer's advance, up to `due`. Returns what was used.
 *  The caller holds the customer's lock. */
export async function useAdvanceOnSale(tx: Tx, customer_id: string, sale_id: string, due: Prisma.Decimal) {
    const used = Prisma.Decimal.min(await advanceHeld(tx, customer_id), due);
    if (used.greaterThan(0)) await spendAdvance(tx, customer_id, { ref_type: "SALE", ref_id: sale_id }, used);
    return used.greaterThan(0) ? used : D(0);
}

export const CustomerPaymentService = {
    async dues(customer_id: string) {
        const customer = await requireCustomer(prisma, customer_id);
        const [left, advance, bills] = await Promise.all([
            openingLeft(prisma, customer_id, customer.opening_due),
            advanceHeld(prisma, customer_id),
            openBills(prisma, customer_id),
        ]);
        return {
            opening_left: left.toFixed(2),
            advance: advance.toFixed(2),
            bills: bills.map((b) => ({
                id: b.id,
                ref_type: b.ref_type,
                sale_date: b.sale_date,
                total: b.total.toFixed(2),
                due: b.due.toFixed(2),
            })),
        };
    },

    /** Every customer's balance, for the customer list. */
    async balances() {
        const ids = (await prisma.customers.findMany({ select: { id: true } })).map((c) => c.id);
        const all = await customerBalances(prisma, ids);
        return [...all].map(([customer_id, b]) => ({
            customer_id,
            opening_left: b.opening_left.toFixed(2),
            sales_due: b.sales_due.toFixed(2),
            owed: b.owed.toFixed(2),
            advance: b.advance.toFixed(2),
        }));
    },

    async receive(customer_id: string, data: ReceiveInput) {
        const include = { payments: true } as const;
        const save = () =>
            prisma.$transaction(async (tx) => {
                await lockCustomer(tx, customer_id);
                const customer = await requireCustomer(tx, customer_id);
                await requireActiveAccount(tx, data.instrument_id);
                const bills = await lockedOpenBills(tx, customer_id);
                const left = await openingLeft(tx, customer_id, customer.opening_due);
                const amount = D(data.amount);
                const parts = data.split
                    ? editedSplit(amount, data.split, left, bills)
                    : oldestFirst(amount, left, bills);

                const extra = {
                    ...(data.transaction_ref !== undefined && {
                        transaction_ref: data.transaction_ref,
                    }),
                    ...(data.note !== undefined && { note: data.note }),
                };
                const group = await tx.customerPayment.create({
                    data: {
                        customer_id,
                        direction: "INCOMING",
                        amount,
                        payment_date: data.payment_date,
                        instrument_id: data.instrument_id,
                        recorded_by_id: data.recorded_by_id,
                        ...(data.client_key !== undefined && { client_key: data.client_key }),
                        ...extra,
                    },
                });
                const row = {
                    payment_date: data.payment_date,
                    to_instrument_id: data.instrument_id,
                    handled_by_id: data.recorded_by_id,
                    customer_payment_id: group.id,
                    ...extra,
                };
                if (parts.opening.greaterThan(0))
                    await writePayment(tx, {
                        ...row,
                        ref_type: "CUSTOMER_OPENING",
                        ref_id: customer_id,
                        amount: parts.opening.toNumber(),
                    });
                for (const b of parts.bills)
                    await writePayment(tx, {
                        ...row,
                        ref_type: b.ref_type,
                        ref_id: b.id,
                        amount: b.amount.toNumber(),
                    });
                if (parts.advance.greaterThan(0))
                    await tx.payment.create({
                        data: {
                            ...row,
                            direction: "INCOMING",
                            ref_type: "CUSTOMER_ADVANCE",
                            ref_id: customer_id,
                            amount: parts.advance,
                        },
                    });
                await audit(tx, {
                    table: "CustomerPayment",
                    record_id: group.id,
                    action: "CREATE",
                    actor_id: data.recorded_by_id,
                    note: "Payment received from customer",
                    after: JSON.parse(JSON.stringify(parts)),
                });
                return tx.customerPayment.findUniqueOrThrow({ where: { id: group.id }, include });
            });
        const { client_key } = data;
        try {
            return client_key === undefined
                ? await save()
                : await findByClientKey(
                      () => prisma.customerPayment.findUnique({ where: { client_key }, include }),
                      save,
                  );
        } catch (err) {
            return handlePrismaWriteError(err);
        }
    },

    /** Settles one due already there from the advance held. No cash moves: advance rows are re-pointed. */
    async useAdvance(customer_id: string, data: UseAdvanceInput, actor_id: string) {
        return prisma.$transaction(async (tx) => {
            await lockCustomer(tx, customer_id);
            const customer = await requireCustomer(tx, customer_id);
            const held = await advanceHeld(tx, customer_id);
            if (D(data.amount).greaterThan(held))
                throw AppError.badRequest(`This customer holds an advance of ${held.toFixed(2)}`, {
                    fields: { amount: `The advance held is ${held.toFixed(2)}` },
                });
            const bills = await lockedOpenBills(tx, customer_id);
            const left = await openingLeft(tx, customer_id, customer.opening_due);
            const parts = editedSplit(held, [data], left, bills);

            if (parts.opening.greaterThan(0))
                await spendAdvance(
                    tx,
                    customer_id,
                    { ref_type: "CUSTOMER_OPENING", ref_id: customer_id },
                    parts.opening,
                );
            for (const b of parts.bills)
                await spendAdvance(tx, customer_id, { ref_type: b.ref_type, ref_id: b.id }, b.amount);
            await audit(tx, {
                table: "Customers",
                record_id: customer_id,
                action: "UPDATE",
                actor_id,
                note: "Advance used on dues",
                before: { advance: held.toFixed(2) },
                after: JSON.parse(JSON.stringify(parts)),
            });
            return { used: D(data.amount).toFixed(2), advance: parts.advance.toFixed(2) };
        });
    },

    /** Money the farm gives back, up to the advance the customer holds. */
    async refund(customer_id: string, data: RefundInput) {
        try {
            return await prisma.$transaction(async (tx) => {
                await lockCustomer(tx, customer_id);
                await requireCustomer(tx, customer_id);
                await requireActiveAccount(tx, data.instrument_id);
                const held = await advanceHeld(tx, customer_id);
                if (D(data.amount).greaterThan(held))
                    throw AppError.badRequest(
                        `This customer holds an advance of ${held.toFixed(2)}`,
                        { fields: { amount: `The advance held is ${held.toFixed(2)}` } },
                    );
                const shared = {
                    direction: "OUTGOING" as const,
                    amount: data.amount,
                    payment_date: data.payment_date,
                    ...(data.transaction_ref !== undefined && {
                        transaction_ref: data.transaction_ref,
                    }),
                    ...(data.note !== undefined && { note: data.note }),
                };
                const group = await tx.customerPayment.create({
                    data: {
                        ...shared,
                        customer_id,
                        instrument_id: data.instrument_id,
                        recorded_by_id: data.recorded_by_id,
                        payments: {
                            create: {
                                ...shared,
                                ref_type: "CUSTOMER_ADVANCE",
                                ref_id: customer_id,
                                from_instrument_id: data.instrument_id,
                                handled_by_id: data.recorded_by_id,
                            },
                        },
                    },
                    include: { payments: true },
                });
                await audit(tx, {
                    table: "CustomerPayment",
                    record_id: group.id,
                    action: "CREATE",
                    actor_id: data.recorded_by_id,
                    note: "Advance given back to customer",
                    after: { amount: D(data.amount).toFixed(2) },
                });
                return group;
            });
        } catch (err) {
            return handlePrismaWriteError(err);
        }
    },

    /** A customer payment (or refund) entered by mistake: taken out whole, its dues come back. */
    async remove(customer_id: string, payment_id: string, reason: string, actor_id: string) {
        await prisma.$transaction(async (tx) => {
            await lockCustomer(tx, customer_id);
            const group = await tx.customerPayment.findFirst({
                where: { id: payment_id, customer_id },
                include: { payments: true },
            });
            if (!group) throw AppError.notFound("Customer payment");
            if (await tx.saleReturn.findUnique({ where: { advance_payment_id: payment_id } }))
                throw AppError.conflict(
                    "This advance came from a return; give it back with Refund instead",
                );
            await lockBills(
                tx,
                group.payments
                    .filter((p) => p.ref_type === "SALE" || p.ref_type === "BIRD_SALE")
                    .map((p) => p.ref_id),
            );
            // A sale return may already have given some of this back (SALE_REFUND): taking the receipt out would
            // leave that sale paid less than nothing.
            const fromSale = new Map<string, Prisma.Decimal>();
            for (const p of group.payments)
                if (p.ref_type === "SALE")
                    fromSale.set(p.ref_id, (fromSale.get(p.ref_id) ?? D(0)).plus(p.amount));
            const paid = await saleMoney(tx, [...fromSale.keys()]);
            for (const [sale_id, amount] of fromSale)
                if (paid.get(sale_id)!.paid.minus(amount).isNegative())
                    throw AppError.conflict(
                        "Some of this money was already given back on a sale return, so this payment can't be removed",
                    );
            const advance = group.payments
                .filter((p) => p.ref_type === "CUSTOMER_ADVANCE" && p.direction === "INCOMING")
                .reduce((s, p) => s.plus(p.amount), D(0));
            if ((await advanceHeld(tx, customer_id)).minus(advance).isNegative())
                throw AppError.conflict(
                    "Some of this was already given back to the customer -- remove that refund first",
                );
            await audit(tx, {
                table: "CustomerPayment",
                record_id: payment_id,
                action: "DELETE",
                actor_id,
                note: `Customer payment removed: ${reason}`,
                before: JSON.parse(JSON.stringify(group)),
            });
            await tx.payment.deleteMany({ where: { customer_payment_id: payment_id } });
            await tx.customerPayment.delete({ where: { id: payment_id } });
        });
    },

    async setOpening(customer_id: string, data: OpeningInput, actor_id: string) {
        return prisma.$transaction(async (tx) => {
            await lockCustomer(tx, customer_id);
            const before = await requireCustomer(tx, customer_id);
            const left = await openingLeft(tx, customer_id, D(data.opening_due));
            if (left.isNegative())
                throw AppError.conflict(
                    `${D(data.opening_due).minus(left).toFixed(2)} has already been received on this old balance`,
                );
            const opening = {
                opening_due: D(data.opening_due),
                opening_date: data.opening_date,
                opening_note: data.opening_note ?? null,
            };
            const customer = await tx.customers.update({
                where: { id: customer_id },
                data: opening,
            });
            await audit(tx, {
                table: "Customers",
                record_id: customer_id,
                action: "UPDATE",
                actor_id,
                note: "Old balance set",
                before: JSON.parse(
                    JSON.stringify({
                        opening_due: before.opening_due,
                        opening_date: before.opening_date,
                        opening_note: before.opening_note,
                    }),
                ),
                after: JSON.parse(JSON.stringify(opening)),
            });
            return customer;
        });
    },
};

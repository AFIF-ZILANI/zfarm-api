import { Prisma } from "../../prisma/generated/prisma/client";
import type { Db } from "@lib/audit";

type Money = Map<string, { paid: Prisma.Decimal; due: Prisma.Decimal }>;

/**
 * What a sale or bird sale has really been paid and still owes. The row's own paid_amount / due_amount are
 * a create-time snapshot (see lib/paid-at-create.ts): new rows store paid_amount 0 and the money paid, at
 * create or later, lives in Payment rows. Rows from before that may still carry a stored paid_amount. So
 * paid = stored paid_amount + every payment on the sale, due = stored due_amount - every payment. Every
 * reader goes through here -- clients must never re-derive it.
 */
async function money(db: Db, ref_type: "SALE" | "BIRD_SALE", ids: string[]): Promise<Money> {
    const where = { id: { in: ids } };
    const select = { id: true, paid_amount: true, due_amount: true } as const;
    const [owed, payments] = await Promise.all([
        ref_type === "SALE"
            ? db.sale.findMany({ where, select })
            : db.birdSale.findMany({ where, select }),
        db.payment.groupBy({
            by: ["ref_id"],
            where: { ref_type, ref_id: { in: ids } },
            _sum: { amount: true },
        }),
    ]);
    const paidBy = new Map(payments.map((p) => [p.ref_id, p._sum.amount]));
    return new Map(
        owed.map((row) => {
            const payments = paidBy.get(row.id) ?? new Prisma.Decimal(0);
            return [
                row.id,
                { paid: row.paid_amount.plus(payments), due: row.due_amount.minus(payments) },
            ];
        }),
    );
}

export const saleMoney = (db: Db, ids: string[]) => money(db, "SALE", ids);
export const birdSaleMoney = (db: Db, ids: string[]) => money(db, "BIRD_SALE", ids);

/** The two response fields a sale row carries beside its stored snapshot, to 2 places. */
export function moneyFields(m: Money, id: string) {
    const { paid, due } = m.get(id)!;
    return { paid: paid.toFixed(2), due: due.toFixed(2) };
}

export type CustomerBalance = {
    opening_left: Prisma.Decimal;
    sales_due: Prisma.Decimal;
    /** Old balance left + what every sale and bird sale still owes. */
    owed: Prisma.Decimal;
    /** Received ahead and not used yet, less what was given back. Never netted off `owed`. */
    advance: Prisma.Decimal;
};

/** Each customer's balance, from the sales, bird sales and payments themselves -- no stored copy. */
export async function customerBalances(
    db: Db,
    customer_ids: string[],
): Promise<Map<string, CustomerBalance>> {
    const where = { customer_id: { in: customer_ids } };
    const select = { id: true, customer_id: true } as const;
    const [customers, sales, birdSales, own] = await Promise.all([
        db.customers.findMany({
            where: { id: { in: customer_ids } },
            select: { id: true, opening_due: true },
        }),
        db.sale.findMany({ where, select }),
        db.birdSale.findMany({ where, select }),
        db.payment.groupBy({
            by: ["ref_id", "ref_type", "direction"],
            where: {
                ref_type: { in: ["CUSTOMER_OPENING", "CUSTOMER_ADVANCE"] },
                ref_id: { in: customer_ids },
            },
            _sum: { amount: true },
        }),
    ]);
    const [sm, bm] = await Promise.all([
        saleMoney(db, sales.map((s) => s.id)),
        birdSaleMoney(db, birdSales.map((s) => s.id)),
    ]);
    const zero = new Prisma.Decimal(0);
    const dueBy = new Map<string, Prisma.Decimal>();
    for (const [rows, m] of [
        [sales, sm],
        [birdSales, bm],
    ] as const)
        for (const r of rows)
            dueBy.set(r.customer_id!, (dueBy.get(r.customer_id!) ?? zero).plus(m.get(r.id)!.due));
    const sum = (id: string, ref_type: string, direction: string) =>
        own.find((r) => r.ref_id === id && r.ref_type === ref_type && r.direction === direction)
            ?._sum.amount ?? zero;
    return new Map(
        customers.map((c) => {
            const opening_left = c.opening_due.minus(sum(c.id, "CUSTOMER_OPENING", "INCOMING"));
            const sales_due = dueBy.get(c.id) ?? zero;
            const advance = sum(c.id, "CUSTOMER_ADVANCE", "INCOMING").minus(
                sum(c.id, "CUSTOMER_ADVANCE", "OUTGOING"),
            );
            return [c.id, { opening_left, sales_due, owed: opening_left.plus(sales_due), advance }];
        }),
    );
}

export async function customerBalance(db: Db, customer_id: string): Promise<CustomerBalance> {
    const zero = new Prisma.Decimal(0);
    return (
        (await customerBalances(db, [customer_id])).get(customer_id) ?? {
            opening_left: zero,
            sales_due: zero,
            owed: zero,
            advance: zero,
        }
    );
}

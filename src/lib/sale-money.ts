import { Prisma } from "../../prisma/generated/prisma/client";
import type { Db } from "@lib/audit";

type Money = Map<string, { paid: Prisma.Decimal; due: Prisma.Decimal }>;

/**
 * What a sale or bird sale has really been paid and still owes. The row's own paid_amount / due_amount are
 * a create-time snapshot (see lib/paid-at-create.ts): new rows store paid_amount 0 and the money paid, at
 * create or later, lives in Payment rows. Rows from before that may still carry a stored paid_amount, already
 * netted off due_amount. A sale also loses what returns credited (returned_total) and gets back what a return
 * gave back (SALE_REFUND, money out). So:
 *   sale:      paid = paid_amount + Σ SALE − Σ SALE_REFUND,  due = due_amount − returned_total − (Σ SALE − Σ SALE_REFUND)
 *   bird sale: paid = paid_amount + Σ BIRD_SALE,             due = due_amount − Σ BIRD_SALE
 * Every reader goes through here -- clients must never re-derive it.
 */
async function money(db: Db, ref_type: "SALE" | "BIRD_SALE", ids: string[]): Promise<Money> {
    const where = { id: { in: ids } };
    const zero = new Prisma.Decimal(0);
    const [owed, payments] = await Promise.all([
        ref_type === "SALE"
            ? db.sale.findMany({
                  where,
                  select: { id: true, paid_amount: true, due_amount: true, returned_total: true },
              })
            : db.birdSale
                  .findMany({ where, select: { id: true, paid_amount: true, due_amount: true } })
                  .then((rows) => rows.map((r) => ({ ...r, returned_total: zero }))),
        db.payment.groupBy({
            by: ["ref_id", "ref_type"],
            where: {
                ref_type: { in: ref_type === "SALE" ? ["SALE", "SALE_REFUND"] : [ref_type] },
                ref_id: { in: ids },
            },
            _sum: { amount: true },
        }),
    ]);
    const net = new Map<string, Prisma.Decimal>();
    for (const p of payments) {
        const amount = p._sum.amount ?? zero;
        const signed = p.ref_type === "SALE_REFUND" ? amount.negated() : amount;
        net.set(p.ref_id, (net.get(p.ref_id) ?? zero).plus(signed));
    }
    return new Map(
        owed.map((row) => {
            const payments = net.get(row.id) ?? zero;
            return [
                row.id,
                {
                    paid: row.paid_amount.plus(payments),
                    due: row.due_amount.minus(row.returned_total).minus(payments),
                },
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

import { Prisma } from "../../prisma/generated/prisma/client";
import type { Db } from "@lib/audit";

type Money = Map<string, { paid: Prisma.Decimal; due: Prisma.Decimal }>;

/**
 * What a sale or bird sale has really been paid and still owes. The row's own paid_amount / due_amount are
 * a create-time snapshot (see lib/paid-at-create.ts): the money paid, at create or later, lives in Payment
 * rows. So paid = every payment on the sale, due = the stored due minus those payments. Every reader goes
 * through here -- clients must never re-derive it.
 */
async function money(db: Db, ref_type: "SALE" | "BIRD_SALE", ids: string[]): Promise<Money> {
    const where = { id: { in: ids } };
    const select = { id: true, due_amount: true } as const;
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
            const paid = paidBy.get(row.id) ?? new Prisma.Decimal(0);
            return [row.id, { paid, due: row.due_amount.minus(paid) }];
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

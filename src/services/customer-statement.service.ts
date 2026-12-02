import prisma from "@lib/db";
import { AppError } from "@lib/app-error";
import { farmDay } from "@lib/farm-day";
import { Prisma } from "../../prisma/generated/prisma/client";

/**
 * A customer's khata, worked out on read from what's already recorded -- no stored balance to disagree with.
 * Positive = the customer owes the farm, negative = the customer holds an advance. The closing balance is
 * customerBalance(...) owed less advance (lib/sale-money.ts).
 *
 * Same shape as the supplier statement (supplier-statement.service.ts) so one web card can show both.
 * Using an advance on a sale adds no line: the earlier payment and the sale already balance.
 * A sale return is a credit line (RETURN, what it took off the sale); money a return gave back is a debit
 * line (SALE_REFUND). A return kept as advance shows the same give-back plus the advance received, so the
 * closing balance still agrees with customerBalance; that received line is the money re-booked as an advance,
 * not new money, so it stays out of `received` and sorts after the return and its give-back.
 *
 * ponytail: the whole history is read to run the balance, then cut to the range -- a few hundred rows per
 * customer. Start from a stored month-end balance if one customer ever has tens of thousands.
 */

export type StatementKind =
    | "OPENING"
    | "SALE"
    | "BIRD_SALE"
    | "PAYMENT"
    | "RETURN"
    | "SALE_REFUND"
    | "ADVANCE_REFUND";
export type StatementLine = {
    id: string;
    kind: StatementKind;
    date: Date;
    label: string;
    /** What it adds to the balance (old balance, sale, money given back), or null for a credit. */
    adds: string | null;
    /** What it takes off the balance (a payment, or a return's credit), or null. */
    paid: string | null;
    balance: string;
    /** The sale or bird sale the line is about, or null. */
    ref_type: "SALE" | "BIRD_SALE" | null;
    ref_id: string | null;
    /** Set on what Receive payment or a refund recorded: these can be removed. */
    customer_payment_id: string | null;
    account: string | null;
    transaction_ref: string | null;
    note: string | null;
    settled: { label: string; amount: string }[];
};

const D = (v: Prisma.Decimal | number | null | undefined) => new Prisma.Decimal(v ?? 0);
const ORDER: StatementKind[] = [
    "OPENING",
    "SALE",
    "BIRD_SALE",
    "PAYMENT",
    "RETURN",
    "SALE_REFUND",
    "ADVANCE_REFUND",
];
/** The farm day a line belongs to. Date-only rows are midnight UTC and keep their own day; an instant (an
 * ingested bird sale, a payment taken at 04:30 Dhaka) goes to the Dhaka farm day, not the UTC one. */
const dayOf = (d: Date) => farmDay(d).toISOString().slice(0, 10);

type Entry = Omit<StatementLine, "adds" | "paid" | "balance"> & {
    amount: Prisma.Decimal;
    created_at: Date;
    /** The advance a return kept: money already received, booked again -- not money received now. */
    rebooked?: true;
};
/** Takes off the balance: money received, or a sale return's credit. */
const isCredit = (k: StatementKind) => k === "PAYMENT" || k === "RETURN";

async function entriesFor(customer_id: string): Promise<Entry[]> {
    const customer = await prisma.customers.findUnique({ where: { id: customer_id } });
    if (!customer) throw AppError.notFound("Customer");
    const where = { customer_id };
    const [sales, birdSales, groups, returns] = await Promise.all([
        prisma.sale.findMany({ where }),
        prisma.birdSale.findMany({ where }),
        prisma.customerPayment.findMany({
            where,
            include: { payments: true, instrument: { select: { label: true } } },
        }),
        prisma.saleReturn.findMany({ where: { sale: where } }),
    ]);
    const direct = await prisma.payment.findMany({
        where: {
            customer_payment_id: null,
            OR: [
                // SALE_REFUND: money a sale return gave back, against the sale.
                {
                    ref_type: { in: ["SALE", "SALE_REFUND"] },
                    ref_id: { in: sales.map((s) => s.id) },
                },
                { ref_type: "BIRD_SALE", ref_id: { in: birdSales.map((s) => s.id) } },
            ],
        },
        include: {
            to_instrument: { select: { label: true } },
            from_instrument: { select: { label: true } },
        },
    });

    const kept = new Set(
        returns.flatMap((r) => (r.advance_payment_id ? [r.advance_payment_id] : [])),
    );
    const billDate = new Map<string, Date>();
    for (const b of [...sales, ...birdSales]) billDate.set(b.id, b.sale_date);
    const billLabel = (ref_type: string, id: string) =>
        `${ref_type === "SALE" ? "Sale" : "Bird sale"} of ${dayOf(billDate.get(id)!)}`;
    const blank = {
        ref_type: null,
        ref_id: null,
        customer_payment_id: null,
        account: null,
        transaction_ref: null,
        note: null,
        settled: [],
    };

    const out: Entry[] = [];
    if (customer.opening_due.greaterThan(0))
        out.push({
            ...blank,
            id: `opening:${customer.id}`,
            kind: "OPENING",
            date: customer.opening_date!,
            label: "Old balance",
            note: customer.opening_note,
            amount: customer.opening_due,
            created_at: customer.created_at,
        });
    for (const [ref_type, rows] of [
        ["SALE", sales],
        ["BIRD_SALE", birdSales],
    ] as const)
        for (const s of rows) {
            const line = {
                ...blank,
                ref_type,
                ref_id: s.id,
                date: s.sale_date,
                created_at: s.created_at,
            };
            // What the customer was charged: a bird sale's total is gross of its discount.
            const total = "total" in s ? s.total : s.total_amount.minus(s.discount_amount);
            out.push({
                ...line,
                id: s.id,
                kind: ref_type,
                label: ref_type === "SALE" ? "Sale" : "Bird sale",
                amount: total,
            });
            // Older rows stored what was paid on them, with no Payment row behind it.
            if (s.paid_amount.greaterThan(0))
                out.push({
                    ...line,
                    id: `${s.id}:paid`,
                    kind: "PAYMENT",
                    label: "Paid when recorded",
                    amount: s.paid_amount,
                    settled: [
                        { label: billLabel(ref_type, s.id), amount: s.paid_amount.toFixed(2) },
                    ],
                });
        }
    for (const r of returns)
        out.push({
            ...blank,
            id: r.id,
            kind: "RETURN",
            date: r.return_date,
            label: "Return",
            ref_type: "SALE",
            ref_id: r.sale_id,
            note: r.reason,
            amount: r.credit,
            created_at: r.created_at,
        });
    for (const g of groups) {
        const refund = g.direction === "OUTGOING";
        const rank = { CUSTOMER_OPENING: 0, SALE: 1, BIRD_SALE: 1, CUSTOMER_ADVANCE: 2 } as Record<
            string,
            number
        >;
        const parts = [...g.payments].sort(
            (a, b) =>
                (rank[a.ref_type] ?? 3) - (rank[b.ref_type] ?? 3) ||
                Number(billDate.get(a.ref_id) ?? 0) - Number(billDate.get(b.ref_id) ?? 0),
        );
        out.push({
            ...blank,
            id: g.id,
            kind: refund ? "ADVANCE_REFUND" : "PAYMENT",
            date: g.payment_date,
            label: refund ? "Advance given back" : "Received",
            customer_payment_id: g.id,
            account: g.instrument.label,
            transaction_ref: g.transaction_ref,
            note: g.note,
            amount: g.amount,
            created_at: g.created_at,
            ...(kept.has(g.id) && { rebooked: true as const }),
            settled: refund
                ? []
                : parts.map((p) => ({
                      label:
                          p.ref_type === "CUSTOMER_OPENING"
                              ? "Old balance"
                              : p.ref_type === "SALE" || p.ref_type === "BIRD_SALE"
                                ? billLabel(p.ref_type, p.ref_id)
                                : "Advance",
                      amount: p.amount.toFixed(2),
                  })),
        });
    }
    for (const p of direct) {
        if (p.ref_type === "SALE_REFUND") {
            out.push({
                ...blank,
                id: p.id,
                kind: "SALE_REFUND",
                date: p.payment_date,
                label: "Money given back",
                ref_type: "SALE",
                ref_id: p.ref_id,
                account: p.from_instrument?.label ?? null,
                transaction_ref: p.transaction_ref,
                note: p.note,
                amount: p.amount,
                created_at: p.created_at,
            });
            continue;
        }
        const ref_type = p.ref_type === "SALE" ? "SALE" : "BIRD_SALE";
        out.push({
            ...blank,
            id: p.id,
            kind: "PAYMENT",
            date: p.payment_date,
            label: "Received",
            ref_type,
            ref_id: p.ref_id,
            account: p.to_instrument?.label ?? null,
            transaction_ref: p.transaction_ref,
            note: p.note,
            amount: p.amount,
            created_at: p.created_at,
            settled: [{ label: billLabel(ref_type, p.ref_id), amount: p.amount.toFixed(2) }],
        });
    }

    // On one day the advance a return kept comes after the return and its give-back, so the balance never dips.
    const rank = (e: Entry) =>
        e.rebooked ? ORDER.indexOf("SALE_REFUND") + 0.5 : ORDER.indexOf(e.kind);
    return out.sort(
        (a, b) =>
            dayOf(a.date).localeCompare(dayOf(b.date)) ||
            rank(a) - rank(b) ||
            Number(a.created_at) - Number(b.created_at),
    );
}

export const CustomerStatementService = {
    /** `from` / `to`: YYYY-MM-DD, both included. */
    async statement(
        customer_id: string,
        q: { from?: string | undefined; to?: string | undefined },
    ) {
        let balance = D(0);
        let forward = D(0);
        let sold = D(0);
        let received = D(0);
        const lines: StatementLine[] = [];
        for (const { amount, created_at: _, rebooked, ...e } of await entriesFor(customer_id)) {
            const day = dayOf(e.date);
            if (q.to !== undefined && day > q.to) break;
            balance = isCredit(e.kind) ? balance.minus(amount) : balance.plus(amount);
            if (q.from !== undefined && day < q.from) {
                forward = balance;
                continue;
            }
            if (e.kind === "SALE" || e.kind === "BIRD_SALE") sold = sold.plus(amount);
            if (e.kind === "PAYMENT" && !rebooked) received = received.plus(amount);
            lines.push({
                ...e,
                // The day it is filed under, so what is shown always agrees with from / to.
                date: farmDay(e.date),
                adds: isCredit(e.kind) ? null : amount.toFixed(2),
                paid: isCredit(e.kind) ? amount.toFixed(2) : null,
                balance: balance.toFixed(2),
            });
        }
        return {
            brought_forward: forward.toFixed(2),
            lines,
            closing: balance.toFixed(2),
            sold: sold.toFixed(2),
            received: received.toFixed(2),
        };
    },
};

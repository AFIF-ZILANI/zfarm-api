import { Prisma } from "../../prisma/generated/prisma/client";
import { AppError } from "@lib/app-error";

type Ref = "SALE" | "BIRD_SALE" | "PURCHASE" | "EXPENSE";

/** Wage and fee expenses are settled by their payroll payout's own PAYROLL Payment -- never by an EXPENSE
 * payment, and never counted as an expense still owed. */
export const PAYROLL_EXPENSE_CATEGORIES = ["SALARY", "FESTIVAL_BONUS", "SALARY_TRANSFER_FEE"];

/** Loan interest is written by LoanService and settled by the loan's own installment payment. */
export const LOAN_INTEREST = "LOAN_INTEREST";

/** An asset disposed before it was paid off: its unpaid cost, booked as a farm cost (lib/asset-book).
 * The money left when the asset was bought, so nobody is owed anything. */
export const EQUIPMENT_WRITE_OFF = "EQUIPMENT_WRITE_OFF";

/** Expenses settled by some other payment (a payout, a loan installment) or by none at all (a write-off):
 * never paid as an expense, never counted as still owed. */
export const NEVER_OWED_EXPENSE_CATEGORIES = [...PAYROLL_EXPENSE_CATEGORIES, LOAN_INTEREST, EQUIPMENT_WRITE_OFF];

/**
 * A sale or purchase can be recorded with money already paid. That cash has to land somewhere the books
 * can see, so it is written as a Payment against an instrument -- exactly like a payment made later --
 * rather than as a number on the record that no balance or cash position ever counts.
 *
 * The record itself is stored as "nothing paid yet" (paid_amount 0, due_amount = what is owed), and the
 * Payment row carries the cash. Sale and bird sale rows come back from the API with the true `paid` / `due`
 * already worked out (lib/sale-money.ts: paid = stored paid + payments, due = stored due - payments), and
 * the dashboard and summaries use the same sums, so they all agree. That is why the stored paid_amount is
 * 0 on new rows.
 */

/** Fail early, before any write, when money was paid but no account was named. */
export function requirePaidInstrument(
    paid: Prisma.Decimal,
    instrument_id: string | undefined,
    field: string,
    ref: Ref,
) {
    if (paid.greaterThan(0) && instrument_id === undefined) {
        const verb = ref === "PURCHASE" || ref === "EXPENSE" ? "paid from" : "paid into";
        throw AppError.badRequest(`Say which account this was ${verb}`, {
            fields: {
                [field]: `Choose the account the money was ${verb === "paid from" ? "paid from" : "paid into"}`,
            },
        });
    }
}

/** Write the Payment for the amount paid at creation. No-op when nothing was paid. */
export async function recordPaidAtCreate(
    tx: Prisma.TransactionClient,
    p: {
        ref_type: Ref;
        ref_id: string;
        amount: Prisma.Decimal;
        instrument_id: string | undefined;
        date: Date;
        actor_id: string;
        transaction_ref?: string | undefined;
        note?: string | undefined;
    },
) {
    if (!p.amount.greaterThan(0)) return;
    const instrument = p.instrument_id
        ? await tx.paymentInstrument.findUnique({
              where: { id: p.instrument_id },
              select: { is_active: true, label: true },
          })
        : null;
    if (!instrument) throw AppError.badRequest("The account named does not exist");
    if (!instrument.is_active)
        throw AppError.badRequest(`${instrument.label} is inactive -- pick an active account`);

    const incoming = p.ref_type === "SALE" || p.ref_type === "BIRD_SALE";
    await tx.payment.create({
        data: {
            amount: p.amount,
            payment_date: p.date,
            direction: incoming ? "INCOMING" : "OUTGOING",
            ref_type: p.ref_type,
            ref_id: p.ref_id,
            // Money in names where it landed; money out names where it came from.
            ...(incoming
                ? { to_instrument_id: p.instrument_id! }
                : { from_instrument_id: p.instrument_id! }),
            handled_by_id: p.actor_id,
            note: p.note ?? "Paid when recorded",
            ...(p.transaction_ref !== undefined && { transaction_ref: p.transaction_ref }),
        },
    });
}

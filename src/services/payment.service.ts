import prisma from "@lib/db";
import { money } from "@lib/notification-messages";
import { NEVER_OWED_EXPENSE_CATEGORIES } from "@lib/paid-at-create";
import { Prisma, type SplitMove } from "../../prisma/generated/prisma/client";
import { AppError } from "@lib/app-error";
import { handlePrismaWriteError } from "@lib/prisma-errors";
import { findByClientKey } from "@lib/client-key";
import { toSkipTake, buildMeta } from "@lib/pagination";
import {
    NO_BILL_REFS,
    type CreatePaymentInput,
    type ListPaymentsQuery,
    type PaymentRefType,
} from "@validators/payment.validator";

// Every ref a stored row can carry, not just the ones a client may author --
// PAYROLL rows are emitted by EmployeePayout confirmation (wage or bonus) and still have to be
// readable here.
type RefType = PaymentRefType;
// An advance settles nothing yet, so it has no bill either.
type BillRef = Exclude<
    RefType,
    (typeof NO_BILL_REFS)[number] | "SUPPLIER_ADVANCE" | "CUSTOMER_ADVANCE" | "SALE_REFUND"
>;

const REF_LABEL: Record<BillRef, string> = {
    SALE: "Sale",
    BIRD_SALE: "Bird sale",
    PURCHASE: "Purchase",
    EXPENSE: "Expense",
    PAYROLL: "Payout",
    LOAN: "Loan",
    SUPPLIER_OPENING: "Supplier",
    CUSTOMER_OPENING: "Customer",
};

/** What an over-payment message calls the bill. */
const DUE_NOUN: Record<BillRef, string> = {
    SALE: "sale",
    BIRD_SALE: "bird sale",
    PURCHASE: "purchase",
    EXPENSE: "expense",
    PAYROLL: "payout",
    LOAN: "loan",
    SUPPLIER_OPENING: "old balance",
    CUSTOMER_OPENING: "old balance",
};

/** Money in or out follows from what the payment settles -- never from the client. A LOAN payment
 * authored here is an installment; the money borrowed comes in through LoanService. A TRANSFER is
 * stored OUTGOING only because the column needs a value: it names both accounts and every cash total
 * leaves it out. */
const DIRECTION = {
    SALE: "INCOMING",
    BIRD_SALE: "INCOMING",
    PURCHASE: "OUTGOING",
    EXPENSE: "OUTGOING",
    PAYROLL: "OUTGOING",
    LOAN: "OUTGOING",
    OWNER_CAPITAL: "INCOMING",
    OTHER_IN: "INCOMING",
    OWNER_DRAW: "OUTGOING",
    OTHER_OUT: "OUTGOING",
    TRANSFER: "OUTGOING",
    SUPPLIER_OPENING: "OUTGOING",
    // What was paid ahead; a supplier giving it back is an INCOMING row written by SupplierPaymentService.
    SUPPLIER_ADVANCE: "OUTGOING",
    CUSTOMER_OPENING: "INCOMING",
    // Received ahead; the farm giving it back is an OUTGOING row written by CustomerPaymentService.
    CUSTOMER_ADVANCE: "INCOMING",
    TAX_PAID: "OUTGOING",
    // Money given back on a sale return (SaleReturnService); ref_id = the sale. It un-pays the sale.
    SALE_REFUND: "OUTGOING",
} as const satisfies Record<RefType, "INCOMING" | "OUTGOING">;

const isNoBill = (t: RefType): t is (typeof NO_BILL_REFS)[number] =>
    (NO_BILL_REFS as readonly string[]).includes(t);

/** What a referenced record owes before any Payment rows are netted off.
 * Sale/BirdSale/Purchase carry a create-time `due_amount` snapshot; Expense
 * and PayrollPayout have none, so the whole amount is owed -- and for a payout
 * that whole amount includes the transfer fee, because the fee left the wallet
 * in the same transfer. A loan owes its total_payable. Throws if the ref doesn't exist -- ref_id is
 * polymorphic with no FK behind it, so this is the only thing standing between a typo and an orphaned
 * payment. */
async function owedForRef(
    tx: Prisma.TransactionClient,
    ref_type: BillRef,
    ref_id: string,
): Promise<Prisma.Decimal> {
    const owed = await (async () => {
        switch (ref_type) {
            case "SALE": {
                // Returns take their credit off what the sale owes.
                const sale = await tx.sale.findUnique({
                    where: { id: ref_id },
                    select: { due_amount: true, returned_total: true },
                });
                return sale?.due_amount.minus(sale.returned_total);
            }
            case "BIRD_SALE":
                return (
                    await tx.birdSale.findUnique({
                        where: { id: ref_id },
                        select: { due_amount: true },
                    })
                )?.due_amount;
            case "PURCHASE":
                return (
                    await tx.purchase.findUnique({
                        where: { id: ref_id },
                        select: { due_amount: true },
                    })
                )?.due_amount;
            case "EXPENSE":
                return (
                    await tx.expense.findUnique({ where: { id: ref_id }, select: { amount: true } })
                )?.amount;
            case "PAYROLL": {
                const payout = await tx.employeePayout.findUnique({
                    where: { id: ref_id },
                    select: { amount: true, fee_paid_by_farm: true },
                });
                return payout?.amount.plus(payout.fee_paid_by_farm);
            }
            case "LOAN":
                return (
                    await tx.loan.findUnique({
                        where: { id: ref_id },
                        select: { total_payable: true },
                    })
                )?.total_payable;
            case "SUPPLIER_OPENING":
                return (
                    await tx.suppliers.findUnique({
                        where: { id: ref_id },
                        select: { opening_due: true },
                    })
                )?.opening_due;
            case "CUSTOMER_OPENING":
                return (
                    await tx.customers.findUnique({
                        where: { id: ref_id },
                        select: { opening_due: true },
                    })
                )?.opening_due;
        }
    })();

    if (owed === undefined || owed === null) throw AppError.notFound(REF_LABEL[ref_type]);
    return owed;
}

async function outstandingWithin(
    tx: Prisma.TransactionClient,
    ref_type: BillRef,
    ref_id: string,
): Promise<Prisma.Decimal> {
    // Only payments settling the bill: a loan's own receipt (INCOMING) shares its ref.
    const [owed, paid, refunded] = await Promise.all([
        owedForRef(tx, ref_type, ref_id),
        tx.payment.aggregate({
            where: { ref_type, ref_id, direction: DIRECTION[ref_type] },
            _sum: { amount: true },
        }),
        // Money a sale return gave back is owed again (lib/sale-money.ts has the same formula).
        ref_type === "SALE"
            ? tx.payment.aggregate({
                  where: { ref_type: "SALE_REFUND", ref_id },
                  _sum: { amount: true },
              })
            : null,
    ]);
    const zero = new Prisma.Decimal(0);
    return owed.minus(paid._sum.amount ?? zero).plus(refunded?._sum.amount ?? zero);
}

/** The payments that settle a bill, for a where clause. Only what settles it: the money a loan brought in shares
 * its ref. A sale's also include what its returns gave back (SALE_REFUND), to be taken off -- the same net as
 * lib/sale-money.ts. */
const settling = (ref_type: RefType) =>
    ref_type === "SALE"
        ? { ref_type: { in: ["SALE", "SALE_REFUND"] as RefType[] } }
        : { ref_type, direction: DIRECTION[ref_type] };

// Payment is append-only, same as Purchase/Sale -- no update. due_amount on
// the referenced Purchase/Sale/BirdSale is a create-time snapshot and stays
// that way (those tables are append-only too); outstanding balance is
// computed by summing Payment rows against ref_id at read time, not by
// mutating the original row.
export const PaymentService = {
    async getAll(query: ListPaymentsQuery) {
        const where = {
            ...(query.ref_type !== undefined && { ref_type: query.ref_type }),
            ...(query.ref_id !== undefined && { ref_id: query.ref_id }),
            // A transfer is stored OUTGOING but is neither money in nor out, so no direction lists it.
            ...(query.direction !== undefined && {
                direction: query.direction,
                ...(query.ref_type === undefined && { ref_type: { not: "TRANSFER" as const } }),
            }),
            ...(query.instrument_id !== undefined && {
                OR: [
                    { from_instrument_id: query.instrument_id },
                    { to_instrument_id: query.instrument_id },
                ],
            }),
        };
        const [rows, total] = await Promise.all([
            prisma.payment.findMany({
                where,
                orderBy: { payment_date: "desc" },
                // The customer of a row that is part of one amount received, so the cash book can name them.
                include: { customer_payment: { select: { customer_id: true } } },
                ...toSkipTake(query),
            }),
            prisma.payment.count({ where }),
        ]);
        const payments = rows.map(({ customer_payment, ...p }) => ({
            ...p,
            customer_id: customer_payment?.customer_id ?? null,
        }));
        return { payments, meta: buildMeta(total, query) };
    },

    async getById(id: string) {
        const payment = await prisma.payment.findUnique({ where: { id } });
        if (!payment) throw AppError.notFound("Payment");
        return payment;
    },

    async create(data: CreatePaymentInput) {
        const save = () => prisma.$transaction((tx) => writePayment(tx, data));
        const { client_key } = data;
        try {
            return client_key === undefined
                ? await save()
                : await findByClientKey(
                      () => prisma.payment.findUnique({ where: { client_key } }),
                      save,
                  );
        } catch (err) {
            return handlePrismaWriteError(err);
        }
    },

    /** Total paid per ref_id for one ref type, across every Payment row.
     * Deliberately unpaginated: the Sales tables' Due column needs all of
     * them, and list `limit` is capped at 100, so a list fetch can never be
     * the source without silently dropping older payments. */
    async paidByRef(ref_type: RefType) {
        const grouped = await prisma.payment.groupBy({
            by: ["ref_id", "ref_type"],
            where: settling(ref_type),
            _sum: { amount: true },
        });
        const zero = new Prisma.Decimal(0);
        const net = new Map<string, Prisma.Decimal>();
        for (const row of grouped)
            net.set(
                row.ref_id,
                (net.get(row.ref_id) ?? zero).plus(
                    row.ref_type === "SALE_REFUND"
                        ? (row._sum.amount ?? zero).negated()
                        : (row._sum.amount ?? zero),
                ),
            );
        return [...net].map(([ref_id, total_paid]) => ({
            ref_id,
            total_paid: total_paid.toString(),
        }));
    },

    /** Live outstanding balance for one polymorphic ref -- the owed figure
     * minus every Payment recorded against it. */
    async outstandingForRef(ref_type: RefType, ref_id: string) {
        if (
            isNoBill(ref_type) ||
            ref_type === "SUPPLIER_ADVANCE" ||
            ref_type === "CUSTOMER_ADVANCE" ||
            ref_type === "SALE_REFUND"
        )
            throw AppError.badRequest("This kind of payment has no bill");
        return outstandingWithin(prisma, ref_type, ref_id);
    },

    /** Sum of Payment.amount for a given (ref_type, ref_id) -- the read-time
     * substitute for mutating the referenced record's due_amount. */
    async getTotalPaidForRef(ref_type: RefType, ref_id: string) {
        const grouped = await prisma.payment.groupBy({
            by: ["ref_type"],
            where: { ...settling(ref_type), ref_id },
            _sum: { amount: true },
        });
        const total_paid = grouped.reduce(
            (sum, row) =>
                row.ref_type === "SALE_REFUND"
                    ? sum.minus(row._sum.amount ?? 0)
                    : sum.plus(row._sum.amount ?? 0),
            new Prisma.Decimal(0),
        );
        return { ref_type, ref_id, total_paid };
    },
};

/** A payment as written -- the API's create body, or a loan installment from LoanService. */
export type PaymentWrite = Omit<CreatePaymentInput, "ref_type"> & {
    ref_type:
        | CreatePaymentInput["ref_type"]
        | "LOAN"
        | "SUPPLIER_OPENING"
        | "CUSTOMER_OPENING"
        | "SALE_REFUND";
    supplier_payment_id?: string;
    customer_payment_id?: string;
    /** Set only by ProfitSplitService. */
    split_move?: SplitMove;
};

/**
 * Inside the caller's transaction. Refuses to overpay a record. The outstanding balance is a sum with
 * no row to lock, so the transaction takes an advisory lock on the record first: a concurrent payment
 * waits, then sees what this one paid. This is what keeps every row's outstanding balance >= 0, which
 * in turn is what lets the list summaries compute total due as two scalar sums instead of per-row
 * clamped math. A row with no bill (owner capital/draw, other, transfer) has nothing to overpay.
 */
export async function writePayment(tx: Prisma.TransactionClient, data: PaymentWrite) {
    const ref_type = data.ref_type;
    const noBill = isNoBill(ref_type);
    if (!noBill && data.ref_id === undefined) throw AppError.badRequest("Say which bill this pays");
    if (noBill && data.ref_id !== undefined)
        throw AppError.badRequest("This kind of payment has no bill");

    if (!noBill) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${data.ref_id!}, 0))`;
    }
    if (ref_type === "EXPENSE") {
        // Wage and fee expenses are settled by their payout's own PAYROLL Payment, loan interest by its
        // installment; paying them here as well would send the money out twice.
        const expense = await tx.expense.findUnique({
            where: { id: data.ref_id! },
            select: { category: true },
        });
        if (expense && NEVER_OWED_EXPENSE_CATEGORIES.includes(expense.category)) {
            throw AppError.badRequest(
                "Salary, bonus and loan interest are paid through their payout or loan, and an equipment write-off isn't a bill, so none of them take a payment",
            );
        }
    }
    // One farm account, on the side the money moved -- the other party is on the bill. A transfer
    // moves between two of the farm's own accounts, so it names both.
    const incoming = DIRECTION[ref_type] === "INCOMING";
    const wrongSides =
        ref_type === "TRANSFER"
            ? !data.from_instrument_id ||
              !data.to_instrument_id ||
              data.from_instrument_id === data.to_instrument_id
            : incoming
              ? !data.to_instrument_id || data.from_instrument_id
              : !data.from_instrument_id || data.to_instrument_id;
    if (wrongSides) {
        throw AppError.badRequest(
            ref_type === "TRANSFER"
                ? "Pick the account the money left and a different account it went to"
                : incoming
                  ? "Pick only the account the money was received into"
                  : "Pick only the account the money was paid from",
        );
    }
    // Same rule as paid-at-create: money can't move through a deactivated account (the
    // dashboard cash position only sums active ones, so it would silently vanish).
    for (const id of [data.from_instrument_id, data.to_instrument_id]) {
        if (id === undefined) continue;
        const inst = await tx.paymentInstrument.findUnique({
            where: { id },
            select: { is_active: true, label: true },
        });
        if (!inst) throw AppError.badRequest("That account no longer exists -- pick another one");
        if (!inst.is_active)
            throw AppError.badRequest(`${inst.label} is inactive -- pick an active account`);
    }
    // A refund un-pays its sale: SaleReturnService caps it at what the return credited beyond the due.
    if (!noBill && ref_type !== "SALE_REFUND") {
        const outstanding = await outstandingWithin(tx, ref_type, data.ref_id!);
        if (new Prisma.Decimal(data.amount).greaterThan(outstanding)) {
            const due = outstanding.isZero()
                ? `Nothing is left to pay on this ${DUE_NOUN[ref_type]}`
                : `Only ${money(outstanding)} is still due on this ${DUE_NOUN[ref_type]}`;
            throw AppError.badRequest(due, { fields: { amount: due } });
        }
    }

    // ponytail: a row with no bill points at itself, so every ref_id reader keeps a non-null key.
    const id = crypto.randomUUID();
    return tx.payment.create({
        data: {
            id,
            amount: data.amount,
            payment_date: data.payment_date,
            direction: DIRECTION[ref_type],
            ref_type,
            ref_id: noBill ? id : data.ref_id!,
            ...(data.from_instrument_id !== undefined && {
                from_instrument_id: data.from_instrument_id,
            }),
            ...(data.to_instrument_id !== undefined && {
                to_instrument_id: data.to_instrument_id,
            }),
            ...(data.transaction_ref !== undefined && {
                transaction_ref: data.transaction_ref,
            }),
            ...(data.handled_by_id !== undefined && {
                handled_by_id: data.handled_by_id,
            }),
            ...(data.note !== undefined && { note: data.note }),
            ...(data.client_key !== undefined && { client_key: data.client_key }),
            ...(data.supplier_payment_id !== undefined && {
                supplier_payment_id: data.supplier_payment_id,
            }),
            ...(data.customer_payment_id !== undefined && {
                customer_payment_id: data.customer_payment_id,
            }),
            ...(data.split_move !== undefined && { split_move: data.split_move }),
        },
    });
}

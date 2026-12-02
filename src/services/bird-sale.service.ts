import prisma from "@lib/db";
import { audit } from "@lib/audit";
import { recordPaidAtCreate, requirePaidInstrument } from "@lib/paid-at-create";
import { assertHouseActive } from "@lib/active-guards";
import { Prisma } from "../../prisma/generated/prisma/client";
import { AppError } from "@lib/app-error";
import { handlePrismaWriteError } from "@lib/prisma-errors";
import { findByClientKey } from "@lib/client-key";
import { toSkipTake, buildMeta } from "@lib/pagination";
import { birdSaleMoney, moneyFields } from "@lib/sale-money";
import type {
    BirdSalesSummaryQuery,
    CreateBirdSaleInput,
    ListBirdSalesQuery,
} from "@validators/bird-sale.validator";
import { markEmptiedHousesCleaning } from "@lib/house-turnaround";

// Every read returns the per-house split; a sale is meaningless without where its birds came from.
const withHouses = { houses: { select: { house_id: true, birds_count: true } } } as const;

function buildWhere(query: BirdSalesSummaryQuery) {
    return {
        ...(query.batch_id !== undefined && { batch_id: query.batch_id }),
        ...(query.customer_id !== undefined && { customer_id: query.customer_id }),
        ...(query.grade !== undefined && { grade: query.grade }),
        ...((query.date_from !== undefined || query.date_to !== undefined) && {
            sale_date: {
                ...(query.date_from !== undefined && { gte: query.date_from }),
                ...(query.date_to !== undefined && { lte: query.date_to }),
            },
        }),
    };
}

export const BirdSaleService = {
    async getAll(query: ListBirdSalesQuery) {
        const where = buildWhere(query);
        const [birdSales, total] = await Promise.all([
            prisma.birdSale.findMany({
                where,
                include: withHouses,
                orderBy: { sale_date: "desc" },
                ...toSkipTake(query),
            }),
            prisma.birdSale.count({ where }),
        ]);
        const paid = await birdSaleMoney(
            prisma,
            birdSales.map((s) => s.id),
        );
        return {
            birdSales: birdSales.map((s) => ({ ...s, ...moneyFields(paid, s.id) })),
            meta: buildMeta(total, query),
        };
    },

    /** Whole-set totals for the Bird Sales KPI row -- same rationale as
     * SaleService.summary. total_birds lives here because "Birds sold" is a
     * KPI tile, and summing it over a capped list fetch was the bug. */
    async summary(query: BirdSalesSummaryQuery) {
        const where = buildWhere(query);
        // Unfiltered: every BIRD_SALE payment belongs to some bird sale (see SaleService.summary).
        const unfiltered = Object.keys(where).length === 0;
        const [aggregate, ids] = await Promise.all([
            prisma.birdSale.aggregate({
                where,
                _count: { _all: true },
                _sum: { due_amount: true, total_amount: true, birds_count: true },
            }),
            unfiltered ? [] : prisma.birdSale.findMany({ where, select: { id: true } }),
        ]);
        const paid = await prisma.payment.aggregate({
            where: {
                ref_type: "BIRD_SALE",
                ...(!unfiltered && { ref_id: { in: ids.map((row) => row.id) } }),
            },
            _sum: { amount: true },
        });
        const due = (aggregate._sum.due_amount ?? new Prisma.Decimal(0)).minus(
            paid._sum.amount ?? new Prisma.Decimal(0),
        );
        return {
            count: aggregate._count._all,
            total_revenue: (aggregate._sum.total_amount ?? new Prisma.Decimal(0)).toString(),
            total_due: due.toString(),
            total_birds: aggregate._sum.birds_count ?? 0,
        };
    },

    async getById(id: string) {
        const birdSale = await prisma.birdSale.findUnique({ where: { id }, include: withHouses });
        if (!birdSale) throw AppError.notFound("BirdSale");
        return { ...birdSale, ...moneyFields(await birdSaleMoney(prisma, [id]), id) };
    },

    /** total_amount/due_amount are the only server-computed money fields --
     * net_weight * price_per_kg is unambiguous. Everything regional
     * (dholta/katha) stays exactly as the client sends it. Decrements
     * BatchHouseBalance in the same transaction -- the third of the "only
     * three things allowed to touch that balance" (batch-management-design.md). */
    async create(data: CreateBirdSaleInput) {
        const save = () => prisma.$transaction((tx) => BirdSaleService.createIn(tx, data));
        const { client_key } = data;
        try {
            return client_key === undefined
                ? await save()
                : await findByClientKey(
                      () =>
                          prisma.birdSale.findUnique({
                              where: { client_key },
                              include: withHouses,
                          }),
                      save,
                  );
        } catch (err) {
            return handlePrismaWriteError(err);
        }
    },

    /** The same write inside a caller's transaction: IngestService.confirm claims a staging row and
     * creates the sale as one unit, so a crash or a double-confirm can't leave a sale with no row
     * linked to it, or two sales for one weighing. */
    async createIn(tx: Prisma.TransactionClient, data: CreateBirdSaleInput) {
        // A single house_id is shorthand for one house holding every bird sold.
        const houses = data.houses ?? [{ house_id: data.house_id!, birds_count: data.birds_count }];
        for (const h of houses) await assertHouseActive(tx, h.house_id);
        const total_amount = new Prisma.Decimal(data.net_weight).times(data.price_per_kg);
        const paid_amount = new Prisma.Decimal(data.paid_amount);
        // Discount is money knocked off at the point of sale, not money owed --
        // it reduces what is due rather than sitting there as a receivable
        // nobody will ever collect. Defaults to 0, so every existing caller
        // behaves exactly as before.
        const discount_amount = new Prisma.Decimal(data.discount_amount ?? 0);
        // What is owed once the discount is off; the amount paid now is a Payment (below), not a deduction
        // from this snapshot, so the books and the cash position both see it.
        const due_amount = total_amount.minus(discount_amount);
        if (due_amount.minus(paid_amount).isNegative()) {
            throw AppError.badRequest(
                "paid_amount and discount cannot exceed the computed total_amount",
            );
        }
        requirePaidInstrument(
            paid_amount,
            data.paid_to_instrument_id,
            "paid_to_instrument_id",
            "BIRD_SALE",
        );

        // One conditional UPDATE per house is the guard and the decrement (see MortalityLog).
        for (const h of houses) {
            const { count } = await tx.batchHouseBalance.updateMany({
                where: {
                    batch_id: data.batch_id,
                    house_id: h.house_id,
                    quantity: { gte: h.birds_count },
                },
                data: { quantity: { decrement: h.birds_count } },
            });
            if (count === 0) {
                throw AppError.conflict("Sale quantity exceeds live birds in this house");
            }
        }

        const birdSale = await tx.birdSale.create({
            data: {
                batch_id: data.batch_id,
                houses: { create: houses },
                sale_date: data.sale_date,
                grade: data.grade,
                birds_count: data.birds_count,
                dholta_in_g: data.dholta_in_g,
                total_katha: data.total_katha,
                total_weight: data.total_weight,
                net_weight: data.net_weight,
                price_per_kg: data.price_per_kg,
                total_amount,
                paid_amount: new Prisma.Decimal(0), // see above: the payment carries it
                discount_amount,
                due_amount,
                recorded_by_id: data.recorded_by_id,
                ...(data.client_key !== undefined && { client_key: data.client_key }),
                ...(data.customer_id !== undefined && { customer_id: data.customer_id }),
                ...(data.male_count !== undefined && { male_count: data.male_count }),
                ...(data.female_count !== undefined && { female_count: data.female_count }),
                ...(data.avg_wt_per_katha_kg !== undefined && {
                    avg_wt_per_katha_kg: data.avg_wt_per_katha_kg,
                }),
                ...(data.avg_weight_g !== undefined && { avg_weight_g: data.avg_weight_g }),
            },
            include: withHouses,
        });

        await recordPaidAtCreate(tx, {
            ref_type: "BIRD_SALE",
            ref_id: birdSale.id,
            amount: paid_amount,
            instrument_id: data.paid_to_instrument_id,
            date: data.sale_date,
            actor_id: data.recorded_by_id,
        });

        if (data.labour_cost !== undefined) {
            const labour = await tx.expense.create({
                data: {
                    batch_id: data.batch_id,
                    category: "LABOR",
                    cost_type: "DIRECT",
                    amount: data.labour_cost,
                    date: data.sale_date,
                    remarks: `Loading labour for bird sale ${birdSale.id.slice(0, 8)} (${data.birds_count} birds)`,
                    recorded_by_id: data.recorded_by_id,
                },
            });
            await recordPaidAtCreate(tx, {
                ref_type: "EXPENSE",
                ref_id: labour.id,
                amount: data.labour_paid_from_instrument_id
                    ? new Prisma.Decimal(data.labour_cost)
                    : new Prisma.Decimal(0),
                instrument_id: data.labour_paid_from_instrument_id,
                date: data.sale_date,
                actor_id: data.recorded_by_id,
            });
        }

        await markEmptiedHousesCleaning(
            tx,
            houses.map((h) => h.house_id),
        );

        await audit(tx, {
            table: "BirdSale",
            record_id: birdSale.id,
            action: "CREATE",
            actor_id: data.recorded_by_id,
            note: "Bird sale recorded",
            after: {
                batch_id: data.batch_id,
                houses,
                birds_count: data.birds_count,
                net_weight: String(data.net_weight),
                price_per_kg: String(data.price_per_kg),
                total_amount: total_amount.toString(),
                discount_amount: discount_amount.toString(),
                paid_at_create: paid_amount.toString(),
            },
        });

        return birdSale;
    },
};

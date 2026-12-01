import prisma from "@lib/db";
import { audit } from "@lib/audit";
import { Prisma } from "../../prisma/generated/prisma/client";
import { AppError } from "@lib/app-error";
import { handlePrismaWriteError } from "@lib/prisma-errors";
import { toSkipTake, buildMeta } from "@lib/pagination";
import type {
    CreateBatchInput,
    UpdateBatchInput,
    CloseBatchInput,
    ListBatchesQuery,
} from "@validators/batch.validator";
import { markEmptiedHousesCleaning } from "@lib/house-turnaround";
import { farmDay } from "@lib/farm-day";
import { assetBook } from "@lib/asset-book";
import { nextCharge } from "@lib/asset-charge";
import { getSettlementDays } from "@services/farm-settings.service";

const include = { houseBalances: { include: { house: true } } } as const;

export const BatchService = {
    async getAll(query: ListBatchesQuery) {
        const where = {
            ...(query.status !== undefined && { status: query.status }),
            ...(query.breed !== undefined && { breed: query.breed }),
            ...(query.phase !== undefined && { phase: query.phase }),
        };
        const [batches, total] = await Promise.all([
            prisma.batches.findMany({
                where,
                include,
                // Running batches first (enum order puts RUNNING before
                // CLOSED/SOLD), newest first within each -- what the list page shows.
                orderBy: [{ status: "asc" }, { created_at: "desc" }],
                ...toSkipTake(query),
            }),
            prisma.batches.count({ where }),
        ]);
        return { batches, meta: buildMeta(total, query) };
    },

    async getById(id: string) {
        const batch = await prisma.batches.findUnique({ where: { id }, include });
        if (!batch) throw AppError.notFound("Batch");
        return batch;
    },

    /** Chicks fund a batch financially and physically at the same moment
     * (system-design-arc.md "chicks arrive" flow) -- creates the Batch, the
     * matching INITIAL BatchHouseAllocation, the starting
     * BatchHouseBalance and the Day-1 start-weight sample in one transaction. */
    async create(data: CreateBatchInput) {
        try {
            return await prisma.$transaction(async (tx) => {
                const batch = await tx.batches.create({
                    data: {
                        batch_code: data.batch_code,
                        breed: data.breed,
                        expected_selling_date: data.expected_selling_date,
                        initial_chick_count: data.initial_chick_count,
                        ...(data.starting_date !== undefined && {
                            starting_date: data.starting_date,
                        }),
                    },
                });

                await tx.batchHouseAllocation.create({
                    data: {
                        batch_id: batch.id,
                        to_house_id: data.house_id,
                        quantity: data.initial_chick_count,
                        reason: "INITIAL",
                        recorded_by_id: data.recorded_by_id,
                        idempotency_key: crypto.randomUUID(),
                    },
                });

                // The chicks' start weight is the batch's Day-1 weight sample, so the growth curve begins
                // from it. sample_size = the whole lot: the delivery weight is its total over its count.
                await tx.weightRecords.create({
                    data: {
                        batch_id: batch.id,
                        house_id: data.house_id,
                        average_wt_grams: data.init_chicks_avg_wt,
                        sample_size: data.initial_chick_count,
                        date: farmDay(batch.starting_date),
                        measured_by_id: data.recorded_by_id,
                        idempotency_key: `start-weight-${batch.id}`,
                    },
                });

                await tx.batchHouseBalance.create({
                    data: {
                        batch_id: batch.id,
                        house_id: data.house_id,
                        quantity: data.initial_chick_count,
                    },
                });

                await audit(tx, {
                    table: "Batches",
                    record_id: batch.id,
                    action: "CREATE",
                    actor_id: data.recorded_by_id,
                    note: "Batch started",
                    after: {
                        batch_code: data.batch_code,
                        initial_chick_count: data.initial_chick_count,
                        house_id: data.house_id,
                    },
                });

                return tx.batches.findUniqueOrThrow({ where: { id: batch.id }, include });
            });
        } catch (err) {
            return handlePrismaWriteError(err);
        }
    },

    async update(id: string, data: UpdateBatchInput, actor_id?: string) {
        const batch = await prisma.batches.findUnique({ where: { id } });
        if (!batch) throw AppError.notFound("Batch");
        if (batch.status !== "RUNNING")
            throw AppError.conflict("Cannot edit a batch that isn't RUNNING");

        const { batch_code, breed, phase, expected_selling_date } = data;
        if (!batch_code && !breed && !phase && !expected_selling_date) {
            throw AppError.badRequest("No update fields provided");
        }

        const changes = {
            ...(batch_code && { batch_code }),
            ...(breed && { breed }),
            ...(phase && { phase }),
            ...(expected_selling_date && { expected_selling_date }),
        };
        try {
            return await prisma.$transaction(async (tx) => {
                const updated = await tx.batches.update({ where: { id }, data: changes, include });
                if (actor_id) {
                    const keys = Object.keys(changes) as (keyof typeof changes)[];
                    await audit(tx, {
                        table: "Batches",
                        record_id: id,
                        action: "UPDATE",
                        actor_id,
                        note: `Batch edited: ${keys.join(", ")}`,
                        before: Object.fromEntries(keys.map((k) => [k, String(batch[k])])),
                        after: Object.fromEntries(keys.map((k) => [k, String(changes[k])])),
                    });
                }
                return updated;
            });
        } catch (err) {
            return handlePrismaWriteError(err);
        }
    },

    /** Manual close, per the confirmed design decision (FEATURES.md §2.2) --
     * requires all birds accounted for (balances sum to zero) unless
     * force:true.
     *
     * SOLD opens the settlement window (late costs/income still land); CLOSED is final straight away
     * and charges equipment depreciation (chargeDepreciation). A SOLD batch is charged at finalize(). */
    async close(id: string, data: CloseBatchInput) {
        return prisma.$transaction(async (tx) => {
            // Claim the batch first: of two concurrent closes only one flips it from RUNNING,
            // the other matches nothing. The balance check below throws inside the same
            // transaction, so a refused close rolls the claim back.
            const claimed = await tx.batches.updateMany({
                where: { id, status: "RUNNING" },
                data: { status: data.status, actual_end_date: new Date() },
            });
            if (claimed.count === 0) {
                const exists = await tx.batches.findUnique({ where: { id }, select: { id: true } });
                throw exists ? AppError.conflict("Batch is not RUNNING") : AppError.notFound("Batch");
            }

            const balances = await tx.batchHouseBalance.findMany({ where: { batch_id: id } });
            const remaining = balances.reduce((sum, b) => sum + b.quantity, 0);
            if (remaining !== 0 && !data.force) {
                throw AppError.conflict(
                    `Batch still has ${remaining} live birds allocated -- pass force:true to close anyway`,
                );
            }

            // force:true can close with birds still on the books -- a CLOSED batch has none live,
            // so take them off the books or its houses stay "occupied" forever (see model
            // comment). Each house gets an ADJUSTMENT allocation (no destination = birds
            // removed), so the movement history still adds up to the balance instead of the
            // balance being zeroed out from under it. The key makes a retry a no-op.
            for (const b of balances.filter((b) => b.quantity > 0)) {
                await tx.batchHouseAllocation.upsert({
                    where: { idempotency_key: `force-close:${id}:${b.house_id}` },
                    update: {},
                    create: {
                        batch_id: id,
                        from_house_id: b.house_id,
                        quantity: b.quantity,
                        reason: "ADJUSTMENT",
                        recorded_by_id: data.recorded_by_id,
                        idempotency_key: `force-close:${id}:${b.house_id}`,
                    },
                });
                await tx.batchHouseBalance.update({ where: { id: b.id }, data: { quantity: 0 } });
            }
            await markEmptiedHousesCleaning(tx, balances.map((b) => b.house_id));

            const closed = await tx.batches.findUniqueOrThrow({ where: { id }, include });
            await audit(tx, {
                table: "Batches",
                record_id: id,
                action: "UPDATE",
                actor_id: data.recorded_by_id,
                note: remaining > 0 ? `Batch force-closed as ${data.status} with ${remaining} birds written off` : `Batch closed as ${data.status}`,
                before: { status: "RUNNING" },
                after: { status: data.status, birds_written_off: remaining },
            });

            // SOLD keeps the books open for the settlement window; depreciation is charged once they close.
            if (data.status === "CLOSED") await chargeDepreciation(tx, id);

            return closed;
        });
    },

    /** SOLD -> CLOSED: the settlement window ends and the batch's books are final (see assertBatchOpen). */
    async finalize(id: string, actor_id: string | null) {
        return prisma.$transaction(async (tx) => {
            const claimed = await tx.batches.updateMany({
                where: { id, status: "SOLD" },
                data: { status: "CLOSED" },
            });
            if (claimed.count === 0) {
                const exists = await tx.batches.findUnique({ where: { id }, select: { status: true } });
                if (!exists) throw AppError.notFound("Batch");
                throw AppError.conflict(
                    exists.status === "CLOSED" ? "Batch is already finalised" : "Only a sold batch can be finalised",
                );
            }
            await chargeDepreciation(tx, id);
            // The scan loop has no person to name; its finalise is the window ending, not a decision.
            if (actor_id)
                await audit(tx, {
                    table: "Batches",
                    record_id: id,
                    action: "UPDATE",
                    actor_id,
                    note: "Batch finalised",
                    before: { status: "SOLD" },
                    after: { status: "CLOSED" },
                });
            return tx.batches.findUniqueOrThrow({ where: { id }, include });
        });
    },

    /** Finalise every SOLD batch whose settlement window has passed. Run by the background scan loop. */
    async finalizeDue(now = new Date(), days = getSettlementDays()) {
        const cutoff = new Date(farmDay(now).getTime() - days * 86_400_000);
        const due = await prisma.batches.findMany({
            where: { status: "SOLD", actual_end_date: { lt: cutoff } },
            select: { id: true },
        });
        for (const b of due) await this.finalize(b.id, null);
        return due.length;
    },
};

/**
 * Charge equipment depreciation to a batch whose books are closing. No usage scan is needed:
 *  - house equipment: every ACTIVE asset whose unit sits in a house this batch used, share 1;
 *  - farm-wide (generator, pump): every ACTIVE farm-wide asset, split across the batches running
 *    when this one ended, share 1/n.
 * Only assets bought by the batch's end. The amount comes from the asset's history (lib/asset-charge),
 * so a paid-off asset charges nothing and a life change re-spreads what's left. Upserted with
 * update:{} so a retry never double-charges, and a closed batch's row is never rewritten.
 * Location = the unit's house as of the batch's end, so a SOLD batch's settlement window doesn't move it.
 * ponytail: a move between houses during the batch isn't followed, only where it stood at the end.
 */
async function chargeDepreciation(tx: Prisma.TransactionClient, id: string) {
    const batch = await tx.batches.findUniqueOrThrow({ where: { id }, select: { actual_end_date: true } });
    const end = batch.actual_end_date ?? new Date();

    const placements = await tx.batchHouseAllocation.findMany({
        where: { batch_id: id, to_house_id: { not: null } },
        select: { to_house_id: true },
        distinct: ["to_house_id"],
    });
    const houses = placements.map((p) => p.to_house_id).filter((v): v is string => v !== null);

    // Lock every asset this batch could charge, in id order, so a dispose or another batch closing at
    // the same moment waits and then sees this charge (no paying past the cost, no write-off on top).
    const lockable = await tx.asset.findMany({
        where: { status: "ACTIVE", purchase_date: { lte: end } },
        select: { id: true },
        orderBy: { id: "asc" },
    });
    if (lockable.length === 0) return;
    await tx.$queryRaw`SELECT id FROM "Asset" WHERE id = ANY(${lockable.map((a) => a.id)}) ORDER BY id FOR UPDATE`;

    // Re-read under the lock. A unit already disposed or used up is gone, whatever its asset row says.
    // Location is where the unit was when the batch ended, not when its books close days later.
    const candidates = await tx.asset.findMany({
        where: {
            id: { in: lockable.map((a) => a.id) },
            status: "ACTIVE",
            stock_unit: { status: { in: ["BOUND", "IN_USE"] } },
        },
        include: {
            stock_unit: {
                select: {
                    houseAllocations: {
                        where: { occurred_at: { lte: end } },
                        orderBy: { occurred_at: "desc" },
                        take: 1,
                        select: { house_id: true },
                    },
                },
            },
        },
    });
    const inBatchHouse = (a: (typeof candidates)[number]) => {
        const here = a.stock_unit.houseAllocations[0]?.house_id;
        return here != null && houses.includes(here);
    };
    const farmWide = candidates.filter((a) => a.farm_wide);
    const houseAssets = candidates.filter((a) => !a.farm_wide && inBatchHouse(a));
    if (farmWide.length === 0 && houseAssets.length === 0) return;

    let farmShare = new Prisma.Decimal(1);
    if (farmWide.length > 0) {
        const running = await tx.batches.count({
            where: { starting_date: { lte: end }, OR: [{ actual_end_date: null }, { actual_end_date: { gte: end } }] },
        });
        farmShare = new Prisma.Decimal(1).dividedBy(Math.max(running, 1)).toDecimalPlaces(4);
    }

    const charges = [
        ...houseAssets.map((a) => ({ asset: a, share: new Prisma.Decimal(1) })),
        ...farmWide.map((a) => ({ asset: a, share: farmShare })),
    ];
    for (const { asset, share } of charges) {
        const book = await assetBook(tx, asset);
        const amount = nextCharge({
            cost: asset.purchase_cost,
            life: asset.useful_life_batches,
            charged: book.charged,
            used: book.used,
            share,
        });
        if (amount.isZero()) continue;
        await tx.assetDepreciation.upsert({
            where: { asset_id_batch_id: { asset_id: asset.id, batch_id: id } },
            create: { asset_id: asset.id, batch_id: id, amount, share },
            update: {},
        });
    }
}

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
import { costOfDays, dayNo, paidByDay, postIdle } from "@lib/asset-book";
import { batchShares, idleDays, GAP_TO_NEXT_BATCH, type Arrival, type Move, type Span } from "@lib/asset-days";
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
        }, CHARGE_TX);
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
        }, CHARGE_TX);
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

/** Closing charges every active asset (a few queries each): more room than the 5s default. */
const CHARGE_TX = { timeout: 30_000 };

/**
 * Charge equipment to a batch whose books are closing, by the day (life is in months, lib/asset-days):
 *  - house equipment: each farm day of the batch's run that it occupied the house the unit sat in;
 *  - farm-wide (generator, pump): 1/n of each day it ran, n = batches running that day.
 * Each row records the days it paid, and a day is never paid past 1 across all rows -- so closes in any
 * order, a batch typed in late, a whole-farm switch or a same-day handover can't charge a day twice.
 * The empty days just before a batch arrived (up to GAP_TO_NEXT_BATCH: cleaning, getting ready) are that
 * batch's too. Then idle cost for every ACTIVE asset: days since its idle cursor up to this batch's end
 * in the warehouse, or empty with no batch arriving within the gap, as one row with no batch (a
 * farm-level cost). The cursor stops before an empty spell a batch may still claim.
 * RETIRED assets still pay for the days before they were put away (no idle while away).
 * Only assets with a live unit, bought by the batch's end. Amounts come from the asset's history
 * (lib/asset-charge): a paid-off asset charges nothing, a life change re-spreads what's left.
 * ponytail: loads every batch and house arrival on the farm per close -- dozens of rows at farm scale.
 */
async function chargeDepreciation(tx: Prisma.TransactionClient, id: string) {
    const batch = await tx.batches.findUniqueOrThrow({
        where: { id },
        select: { starting_date: true, actual_end_date: true },
    });
    const end = batch.actual_end_date ?? new Date();

    // Lock every asset this close could charge, in id order, so a dispose or another batch closing at the
    // same moment waits and then sees this charge (no paying past the cost, no write-off on top).
    const lockable = await tx.asset.findMany({
        where: { status: { in: ["ACTIVE", "RETIRED"] }, purchase_date: { lte: end } },
        select: { id: true },
        orderBy: { id: "asc" },
    });
    if (lockable.length === 0) return;
    await tx.$queryRaw`SELECT id FROM "Asset" WHERE id = ANY(${lockable.map((a) => a.id)}) ORDER BY id FOR UPDATE`;

    // Re-read under the lock. A unit already disposed or used up is gone, whatever its asset row says.
    // Location per day = where the unit stood at the end of that day (lib/asset-days).
    const assets = await tx.asset.findMany({
        where: {
            id: { in: lockable.map((a) => a.id) },
            status: { in: ["ACTIVE", "RETIRED"] },
            stock_unit: { status: { in: ["BOUND", "IN_USE"] } },
        },
        include: {
            stock_unit: {
                select: {
                    houseAllocations: { orderBy: { occurred_at: "asc" }, select: { house_id: true, occurred_at: true } },
                },
            },
        },
    });
    if (assets.length === 0) return;

    const [batches, allocations] = await Promise.all([
        tx.batches.findMany({ select: { id: true, starting_date: true, actual_end_date: true } }),
        tx.batchHouseAllocation.findMany({
            where: { to_house_id: { not: null } },
            select: { batch_id: true, to_house_id: true, occurred_at: true, reason: true },
        }),
    ]);
    const spans = new Map<string, Span>(
        batches.map((b) => [b.id, { start: dayNo(b.starting_date), end: b.actual_end_date ? dayNo(b.actual_end_date) : null }]),
    );
    // Placement (INITIAL) counts from the batch's starting date, however late it was typed in.
    const arrivals: Arrival[] = allocations.map((a) => ({
        batch: a.batch_id,
        house: a.to_house_id!,
        day: a.reason === "INITIAL" ? (spans.get(a.batch_id)?.start ?? dayNo(a.occurred_at)) : dayNo(a.occurred_at),
        at: a.occurred_at.getTime(),
    }));
    const startDay = dayNo(batch.starting_date);
    const endDay = dayNo(end);

    for (const asset of assets) {
        const moves: Move[] = asset.stock_unit.houseAllocations.map((m) => ({ day: dayNo(m.occurred_at), house: m.house_id }));
        const common = { farmWide: asset.farm_wide, moves, arrivals, spans };
        const boughtDay = dayNo(asset.purchase_date);
        // Retired with no date on record = put away all along: nothing to charge.
        if (asset.status === "RETIRED" && !asset.retired_at) continue;
        const paid = await paidByDay(tx, asset.id);

        const shares = batchShares({
            ...common,
            batch: id,
            from: Math.max(startDay - GAP_TO_NEXT_BATCH, boughtDay), // the empty days just before it arrived are its
            to: endDay,
            paid,
            ...(asset.retired_at && { before: dayNo(asset.retired_at) }),
        });
        if (shares.size > 0) {
            const c = await costOfDays(tx, asset, shares);
            if (!c.amount.isZero()) {
                await tx.assetDepreciation.upsert({
                    where: { asset_id_batch_id: { asset_id: asset.id, batch_id: id } },
                    create: { asset_id: asset.id, batch_id: id, amount: c.amount, days: c.days, day_shares: c.day_shares },
                    update: {},
                });
                for (const [d, sh] of shares) paid.set(d, (paid.get(d) ?? 0) + sh);
            }
        }

        if (asset.status !== "ACTIVE") continue;
        const from = Math.max(asset.idle_through ? dayNo(asset.idle_through) + 1 : boughtDay, boughtDay);
        if (from > endDay) continue;
        // An empty spell the next batch may still claim (under GAP_TO_NEXT_BATCH old) stays open.
        const idle = idleDays({ ...common, from, to: endDay, today: dayNo(new Date()) });
        if (idle.settledThrough >= from) await postIdle(tx, asset, idle.days, paid, idle.settledThrough);
    }
}

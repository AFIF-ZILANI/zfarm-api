import prisma from "@lib/db";
import { Prisma } from "../../prisma/generated/prisma/client";
import { AppError } from "@lib/app-error";
import { log } from "@lib/logger";
import { handlePrismaWriteError } from "@lib/prisma-errors";
import { toSkipTake, buildMeta } from "@lib/pagination";
import { assertHouseActive } from "@lib/active-guards";
import { batchForUsage } from "@lib/batch-guards";
import {
    assertUnitInHouse,
    isNonDepleting,
    lockLot,
    unitAmount,
    unitLocation,
} from "@lib/coded-stock";
import { StockLedgerService } from "@services/stock-ledger.service";
import type {
    AtLocationQuery,
    BindStockUnitInput,
    BulkStockUnitActionInput,
    ListStockUnitsQuery,
    SetStockUnitStatusInput,
    UseStockUnitInput,
} from "@validators/stock-unit.validator";

// Latest allocation = current location. Included on reads so callers still get "where is it".
const withRelations = {
    // purchase date prefills the asset form (web asset-create-dialog)
    purchase_item: { include: { item: true, purchase: { select: { purchase_date: true } } } },
    houseAllocations: {
        orderBy: { occurred_at: "desc" as const },
        take: 1,
        include: { house: true },
    },
    asset: true,
};

export const StockUnitService = {
    async getAll(query: ListStockUnitsQuery) {
        // house_id = where the unit is now (its latest allocation), not every house it has passed through:
        // the house screen lists what is physically there. Same rule as HouseService.getCodedStock.
        const inHouse =
            query.house_id === undefined
                ? undefined
                : (
                      await prisma.$queryRaw<{ id: string }[]>`
                          SELECT su.id FROM "StockUnit" su
                          JOIN LATERAL (
                              SELECT a.house_id FROM "StockHouseAllocation" a
                              WHERE a.stock_unit_id = su.id
                              ORDER BY a.occurred_at DESC, a.created_at DESC
                              LIMIT 1
                          ) cur ON TRUE
                          WHERE cur.house_id = ${query.house_id}`
                  ).map((r) => r.id);
        const where = {
            ...(query.status !== undefined && { status: query.status }),
            ...(inHouse !== undefined && { AND: [{ id: { in: inHouse } }] }),
            ...(query.purchase_item_id !== undefined && {
                purchase_item_id: query.purchase_item_id,
            }),
            ...((query.category !== undefined || query.item_id !== undefined) && {
                purchase_item: {
                    ...(query.category !== undefined && { item: { category: query.category } }),
                    ...(query.item_id !== undefined && { item_id: query.item_id }),
                },
            }),
            // Search by unit id (the QR payload) -- full scanned id or a fragment.
            ...(query.q !== undefined && {
                id: { contains: query.q, mode: "insensitive" as const },
            }),
        };
        const [stockUnits, total] = await Promise.all([
            prisma.stockUnit.findMany({
                where,
                include: withRelations,
                orderBy: { created_at: "desc" },
                ...toSkipTake(query),
            }),
            prisma.stockUnit.count({ where }),
        ]);
        return { stockUnits, meta: buildMeta(total, query) };
    },

    /** Stock count: every unit that should be physically at one place now -- BOUND or IN_USE, where its
     *  latest allocation puts it. A house holds what was last moved into it; a warehouse holds what
     *  never left (or was returned) from lots bought into it. Unpaginated: a count needs all of them. */
    async atLocation(query: AtLocationQuery) {
        const at =
            query.location_type === "HOUSE"
                ? Prisma.sql`cur.house_id = ${query.location_id}`
                : Prisma.sql`cur.house_id IS NULL AND p.warehouse_id = ${query.location_id}`;
        const item =
            query.item_id === undefined ? Prisma.empty : Prisma.sql`AND i.id = ${query.item_id}`;
        const rows = await prisma.$queryRaw<
            {
                id: string;
                status: string;
                item_id: string;
                name: string;
                category: string;
                unit: string;
            }[]
        >`
            SELECT su.id, su.status, i.id AS item_id, i.name, i.category, i.unit
            FROM "StockUnit" su
            JOIN "PurchaseItem" pi ON pi.id = su.purchase_item_id
            JOIN "Purchase" p ON p.id = pi.purchase_id
            JOIN "Item" i ON i.id = pi.item_id
            LEFT JOIN LATERAL (
                SELECT a.house_id FROM "StockHouseAllocation" a
                WHERE a.stock_unit_id = su.id
                ORDER BY a.occurred_at DESC, a.created_at DESC
                LIMIT 1
            ) cur ON TRUE
            WHERE su.status IN ('BOUND', 'IN_USE') AND ${at} ${item}
            ORDER BY i.name, su.id`;
        return rows.map(({ item_id, name, category, unit, ...u }) => ({
            ...u,
            item: { id: item_id, name, category, unit },
        }));
    },

    /** Per-status totals for the KPI cards -- one aggregate query so counts stay accurate no
     *  matter how many units exist (the list endpoint's page cap would otherwise undercount). */
    async counts() {
        const rows = await prisma.stockUnit.groupBy({ by: ["status"], _count: true });
        return Object.fromEntries(rows.map((r) => [r.status, r._count]));
    },

    async getById(id: string) {
        const unit = await prisma.stockUnit.findUnique({ where: { id }, include: withRelations });
        if (!unit) throw AppError.notFound("StockUnit");
        return unit;
    },

    /** Creates N blank units (status UNASSIGNED, unbound) ahead of need. The row id IS the QR payload. */
    async provision(count: number) {
        return prisma.stockUnit.createManyAndReturn({
            data: Array.from({ length: count }, () => ({})),
        });
    },

    /** UNASSIGNED -> PRINTED once the web print sheet's "did it print?" is confirmed. Reprinting
     *  an already-PRINTED/bound code is a no-op here, so callers can send any printed selection. */
    async markPrinted(ids: string[]) {
        const { count } = await prisma.stockUnit.updateMany({
            where: { id: { in: ids }, status: "UNASSIGNED" },
            data: { status: "PRINTED" },
        });
        return { updated: count };
    },

    /** Binds a printed unit to a purchase lot -- PRINTED -> BOUND. Refused for a lot whose
     *  item isn't flagged is_unit_tracked, so a bulk item (feed, husk) can't end up QR-coded
     *  alongside its own aggregate StockLedger tracking. */
    async bind(id: string, input: BindStockUnitInput) {
        const unit = await prisma.stockUnit.findUnique({ where: { id } });
        if (!unit) throw AppError.notFound("StockUnit");
        if (unit.status === "UNASSIGNED") {
            throw AppError.conflict("Print this code and confirm it printed before binding it");
        }
        if (unit.status !== "PRINTED") {
            throw AppError.conflict(`StockUnit is already ${unit.status.toLowerCase()}`);
        }

        const purchaseItem = await prisma.purchaseItem.findUnique({
            where: { id: input.purchase_item_id },
            include: { item: true },
        });
        if (!purchaseItem)
            throw AppError.badRequest("purchase_item_id does not reference an existing record");
        if (!purchaseItem.item.is_unit_tracked) {
            throw AppError.badRequest(
                `"${purchaseItem.item.name}" isn't tracked by QR code -- use Move Stock instead`,
            );
        }

        try {
            return await prisma.$transaction(async (tx) => {
                // Two phones binding the last slot together would both see room. One lock per lot.
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${input.purchase_item_id}, 0))`;

                let cap = purchaseItem.unit_count;
                if (cap !== null && input.unit_count !== undefined && input.unit_count !== cap) {
                    throw AppError.conflict(`This lot is already split into ${cap} units`);
                }
                if (cap === null && input.unit_count !== undefined) {
                    cap = input.unit_count;
                    await tx.purchaseItem.update({
                        where: { id: input.purchase_item_id },
                        data: { unit_count: cap },
                    });
                }
                if (cap !== null) {
                    const linked = await tx.stockUnit.count({
                        where: { purchase_item_id: input.purchase_item_id },
                    });
                    if (linked >= cap) {
                        throw AppError.conflict(
                            `This lot is full — ${linked} of ${cap} units already linked`,
                        );
                    }
                }

                return tx.stockUnit.update({
                    where: { id },
                    data: {
                        purchase_item_id: input.purchase_item_id,
                        status: "BOUND",
                        bound_at: new Date(),
                        ...(input.bound_by_id !== undefined && { bound_by_id: input.bound_by_id }),
                    },
                });
            });
        } catch (err) {
            if (err instanceof AppError) throw err;
            return handlePrismaWriteError(err);
        }
    },

    /** Records a physical move as a StockHouseAllocation event -- warehouse->house (ALLOCATION),
     *  house->house (REALLOCATION), or house->warehouse (RETURN, house_id null). Type is derived
     *  from the unit's latest event so it can never be recorded out of step with reality.
     *
     *  `stock_transfer_id` is an optional caller-supplied link to the aggregate-quantity
     *  StockTransfer (and its 2 StockLedger rows) this move was part of -- e.g. 10 units scanned
     *  into one "allocate 10L to House Y" batch all pass the same transfer id, so the ledger
     *  stays one movement instead of fragmenting into one pair per unit. relocate() trusts the
     *  id rather than deriving it (that lives in the batch orchestration, not here), and only
     *  checks it actually exists and is for the same item -- not that its quantity/locations
     *  match this exact move. */
    async relocate(
        id: string,
        house_id: string | null,
        idempotency_key: string,
        stock_transfer_id?: string,
        /** Who moved it -- recorded on the transfer this posts. Falls back to whoever recorded the lot. */
        recorded_by_id?: string,
    ) {
        try {
            return await prisma.$transaction((tx) =>
                relocateTx(tx, id, house_id, idempotency_key, stock_transfer_id, recorded_by_id),
            );
        } catch (err) {
            if (err instanceof AppError) throw err;
            return handlePrismaWriteError(err);
        }
    },

    /** DISPOSED is final. Whatever was still in the unit leaves stock with it (see writeOffRemainder).
     *  A unit registered as a live asset is refused: disposing it writes cost off to Finance, so it goes
     *  through the Assets page (admin, with the amount shown), which disposes the unit as well. */
    async dispose(id: string) {
        return prisma.$transaction(async (tx) => {
            const asset = await tx.asset.findUnique({ where: { stock_unit_id: id }, select: { status: true } });
            if (asset && asset.status !== "DISPOSED") {
                throw AppError.conflict(
                    "This is a registered asset. Dispose it on the Assets page, where you can see what gets written off.",
                );
            }
            return disposeUnitTx(tx, id);
        });
    },

    /** "Use an item" on the floor, one scanned unit at a time, where it physically is.
     *  - START: BOUND -> IN_USE (opened). Nothing leaves stock and no Consumption is logged.
     *  - FINISH: BOUND/IN_USE -> CONSUMED, logging a Consumption of exactly what was left in the unit
     *    (StockLedger OUT from this house), so the batch's P&L pays for it.
     *  Equipment is used, not used up: it can be started, but leaves through dispose(), not FINISH. */
    async use(id: string, input: UseStockUnitInput) {
        try {
            return await prisma.$transaction(async (tx) => {
                await assertHouseActive(tx, input.house_id);
                const unit = await lockedUnit(tx, id);
                const lot = unit.purchase_item;
                if (!lot) throw AppError.badRequest("That code isn't linked to a purchase lot yet");
                const allowed = input.action === "START" ? ["BOUND"] : ["BOUND", "IN_USE"];
                if (!allowed.includes(unit.status)) {
                    throw AppError.conflict(
                        unit.status === "IN_USE"
                            ? "This unit is already in use"
                            : `StockUnit is ${unit.status.toLowerCase().replace("_", " ")}`,
                    );
                }
                // Stock count: a unit found missing elsewhere was really used here -- move it in first,
                // in the same transaction, so the move and the use land together or not at all.
                if (input.move_here) {
                    const latest = await tx.stockHouseAllocation.findFirst({
                        where: { stock_unit_id: id },
                        orderBy: [{ occurred_at: "desc" }, { created_at: "desc" }],
                        select: { house_id: true },
                    });
                    if ((latest?.house_id ?? null) !== input.house_id) {
                        await relocateTx(
                            tx,
                            id,
                            input.house_id,
                            `${input.idempotency_key ?? crypto.randomUUID()}:move`,
                            undefined,
                            input.recorded_by_id,
                        );
                    }
                }
                await assertUnitInHouse(tx, id, input.house_id);

                if (input.action === "START") {
                    return tx.stockUnit.update({ where: { id }, data: { status: "IN_USE" } });
                }
                if (isNonDepleting(lot.item.category)) {
                    throw AppError.badRequest(
                        "Equipment isn't used up -- dispose it when it's done",
                    );
                }

                const batch_id = await batchForUsage(tx, input.house_id, input.date, input.batch_id);
                await lockLot(tx, lot.id);
                const amount = await unitAmount(tx, id, lot);
                if (amount.greaterThan(0)) {
                    const { unit: baseUnit } = await tx.item.findUniqueOrThrow({
                        where: { id: lot.item_id },
                        select: { unit: true },
                    });
                    const consumption = await tx.consumption.create({
                        data: {
                            house_id: input.house_id,
                            item_id: lot.item_id,
                            stock_unit_id: id,
                            // What was left, in the item's base unit -- so quantity and base_quantity agree.
                            quantity: amount,
                            unit: baseUnit,
                            base_quantity: amount,
                            date: input.date,
                            recorded_by_id: input.recorded_by_id,
                            idempotency_key: input.idempotency_key ?? crypto.randomUUID(),
                            ...(batch_id !== undefined && { batch_id }),
                        },
                    });
                    await StockLedgerService.record(tx, {
                        item_id: lot.item_id,
                        quantity: amount,
                        direction: "OUT",
                        reason: "CONSUMPTION",
                        ref_type: "CONSUMPTION",
                        ref_id: consumption.id,
                        location_type: "HOUSE",
                        location_id: input.house_id,
                    });
                }
                return tx.stockUnit.update({ where: { id }, data: { status: "CONSUMED" } });
            });
        } catch (err) {
            if (err instanceof AppError) throw err;
            return handlePrismaWriteError(err);
        }
    },

    /** Stock count: one action for several missing units. Each goes through the same use / relocate /
     *  dispose a single scan does, in its own transaction, so a unit that is refused (finalised batch,
     *  already disposed, ...) is reported on its own and the others still land.
     *  ponytail: one after another -- units of a lot queue on its lock anyway. */
    async bulk(input: BulkStockUnitActionInput, budgetMs = BULK_BUDGET_MS): Promise<BulkUnitResult[]> {
        const { action, house_id, date, recorded_by_id } = input;
        const results: BulkUnitResult[] = [];
        const started = Date.now();
        for (const { id, idempotency_key } of input.units) {
            // However slow the database is, answer before the request times out: units not started are
            // reported retryable (the phone keeps them selected and resends with the same keys).
            if (Date.now() - started > budgetMs) {
                results.push({ id, ok: false, status: 503, message: "Took too long -- tap again to do the rest" });
                continue;
            }
            const key = idempotency_key ?? crypto.randomUUID();
            try {
                if (action === "FINISH" || action === "START") {
                    await this.use(id, {
                        action,
                        house_id: house_id!,
                        date: date ?? new Date(),
                        move_here: true,
                        idempotency_key: key,
                        recorded_by_id,
                    });
                } else if (action === "MOVE" || action === "RETURN") {
                    await this.relocate(id, action === "MOVE" ? house_id! : null, key, undefined, recorded_by_id);
                } else {
                    await this.dispose(id);
                }
                results.push({ id, ok: true });
            } catch (err) {
                results.push(failedUnit(id, err));
            }
        }
        return results;
    },

    /** The manual "change status" action. DISPOSED is final and goes through dispose(); CONSUMED can
     *  only go on to DISPOSED, since its leftover has already left the ledger; UNASSIGNED only comes
     *  from a blank code, never from a status pick. */
    async setStatus(id: string, status: SetStockUnitStatusInput["status"]) {
        if (status === "DISPOSED") return this.dispose(id);
        return prisma.$transaction(async (tx) => {
            const unit = await lockedUnit(tx, id);
            if (unit.status === "DISPOSED")
                throw AppError.conflict("A disposed unit can't change status");
            if (unit.status === "SOLD") throw AppError.conflict("A sold unit can't change status");
            if (
                status === "UNASSIGNED" ||
                status === "PRINTED" ||
                unit.status === "UNASSIGNED" ||
                unit.status === "PRINTED"
            ) {
                throw AppError.badRequest(
                    "Print and bind the code instead of setting UNASSIGNED/PRINTED by hand",
                );
            }
            if (unit.status === "CONSUMED" && status !== "CONSUMED") {
                throw AppError.conflict("A used-up unit can only be disposed");
            }
            if (status === "CONSUMED" && unit.status !== "CONSUMED")
                await writeOffRemainder(tx, unit);
            return tx.stockUnit.update({ where: { id }, data: { status } });
        });
    },

    /** Hard delete -- for mistakenly-provisioned/bound codes. Its house-allocation event log is
     *  purged with it (safe: just move history). A unit that's been consumed from or turned into an
     *  asset is real data, not a mistake, so those are refused rather than silently orphaned. */
    async remove(id: string) {
        const unit = await prisma.stockUnit.findUnique({
            where: { id },
            include: { _count: { select: { consumptions: true } }, asset: true },
        });
        if (!unit) throw AppError.notFound("StockUnit");
        if (unit._count.consumptions > 0 || unit.asset) {
            throw AppError.conflict(
                "Cannot delete a unit with consumption history or a linked asset",
            );
        }
        await prisma.$transaction([
            prisma.stockHouseAllocation.deleteMany({ where: { stock_unit_id: id } }),
            prisma.stockUnit.delete({ where: { id } }),
        ]);
    },
};

/** Stop starting units after this long, well inside the request timeout (TIMEOUT_MS, 30 s). */
const BULK_BUDGET_MS = 20_000;

/** One unit's outcome in a bulk call: done, or the status and words a single call would have answered with. */
export type BulkUnitResult = { id: string; ok: true } | { id: string; ok: false; status: number; message: string };

function failedUnit(id: string, err: unknown): BulkUnitResult {
    let e = err;
    try {
        handlePrismaWriteError(err); // known Prisma failures become AppErrors, as on the single routes
    } catch (converted) {
        e = converted;
    }
    if (e instanceof AppError) return { id, ok: false, status: e.status, message: e.message };
    log.error("[stock-unit bulk] unit failed", { stock_unit_id: id, err: e });
    return { id, ok: false, status: 500, message: "Something went wrong" };
}

/** Dispose a unit inside the caller's transaction: what was left in it leaves stock, status DISPOSED. */
export async function disposeUnitTx(tx: Prisma.TransactionClient, id: string) {
    const unit = await lockedUnit(tx, id);
    if (unit.status === "DISPOSED") throw AppError.conflict("StockUnit is already disposed");
    if (unit.status === "SOLD") throw AppError.conflict("StockUnit is sold, it can't be disposed");
    // A CONSUMED unit's remainder was already written off when it was marked used up.
    if (unit.status !== "CONSUMED") await writeOffRemainder(tx, unit);
    return tx.stockUnit.update({ where: { id }, data: { status: "DISPOSED" } });
}

export async function lockedUnit(tx: Prisma.TransactionClient, id: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${id}, 0))`;
    const unit = await tx.stockUnit.findUnique({
        where: { id },
        include: { purchase_item: { include: { item: { select: { category: true } } } } },
    });
    if (!unit) throw AppError.notFound("StockUnit");
    return unit;
}

/** A unit leaving play (used up or disposed) takes what was still in it out of stock: a WASTAGE OUT of
 *  the remainder (ref_id = the unit) from wherever the unit is, so that location's balance, stock value
 *  and the wastage report all see it. Equipment is written off whole (1 of its base unit). */
async function writeOffRemainder(
    tx: Prisma.TransactionClient,
    unit: Awaited<ReturnType<typeof lockedUnit>>,
) {
    const lot = unit.purchase_item;
    if (!lot) return;
    await lockLot(tx, lot.id);
    const writeOff = await unitAmount(tx, unit.id, lot);
    if (!writeOff.greaterThan(0)) return;
    await StockLedgerService.record(tx, {
        item_id: lot.item_id,
        quantity: writeOff,
        direction: "OUT",
        reason: "WASTAGE",
        ref_type: "ADJUSTMENT",
        ref_id: unit.id,
        ...(await unitLocation(tx, unit.id, lot)),
    });
}

/** relocate() inside the caller's transaction -- use() with move_here moves and draws in one. */
async function relocateTx(
    tx: Prisma.TransactionClient,
    id: string,
    house_id: string | null,
    idempotency_key: string,
    stock_transfer_id?: string,
    recorded_by_id?: string,
) {
    // The unit's current house is "its latest allocation", so two relocations racing
    // would both read the same latest row. One lock per unit makes the second wait.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${id}, 0))`;
    const unit = await tx.stockUnit.findUnique({
        where: { id },
        include: {
            purchase_item: {
                include: {
                    item: { select: { unit: true, category: true } },
                    purchase: { select: { recorded_by_id: true, warehouse_id: true } },
                },
            },
        },
    });
    if (!unit) throw AppError.notFound("StockUnit");
    // A blank code is just a sticker until it's bound to a lot; a used-up or disposed unit isn't
    // anywhere any more. Moving either would give it a location it can't have.
    if (unit.status === "UNASSIGNED" || unit.status === "PRINTED" || !unit.purchase_item) {
        throw AppError.badRequest("This code isn't linked to a purchase lot yet -- bind it first");
    }
    if (unit.status === "DISPOSED" || unit.status === "CONSUMED" || unit.status === "SOLD") {
        throw AppError.conflict(`StockUnit is ${unit.status.toLowerCase()}, it can't be moved`);
    }

    if (stock_transfer_id !== undefined) {
        const transfer = await tx.stockTransfer.findUnique({
            where: { id: stock_transfer_id },
        });
        if (!transfer) throw AppError.notFound("StockTransfer");
        if (!unit.purchase_item || transfer.item_id !== unit.purchase_item.item_id) {
            throw AppError.badRequest("stock_transfer_id is for a different item than this unit");
        }
    }

    {
        {
            // A unit can leave a deactivated house (that's how it's emptied) but not go into one.
            if (house_id !== null) await assertHouseActive(tx, house_id);
            const latest = await tx.stockHouseAllocation.findFirst({
                where: { stock_unit_id: id },
                orderBy: { occurred_at: "desc" },
            });
            const currentHouseId = latest?.house_id ?? null;

            if (house_id === currentHouseId) {
                throw AppError.conflict(
                    house_id === null
                        ? "Unit is already at the warehouse"
                        : "Unit is already at that house",
                );
            }
            const type: "ALLOCATION" | "REALLOCATION" | "RETURN" =
                house_id === null
                    ? "RETURN"
                    : currentHouseId === null
                      ? "ALLOCATION"
                      : "REALLOCATION";

            // The ledger follows the unit: move what's in it from where it is to where it's going,
            // so warehouse and house stock both see the move. Skipped when the caller already
            // recorded the movement as a transfer of its own (the web's "link to ledger").
            let transferId = stock_transfer_id;
            const lot = unit.purchase_item!;
            if (transferId === undefined) {
                await lockLot(tx, lot.id);
                const amount = await unitAmount(tx, id, lot);
                if (amount.greaterThan(0)) {
                    const from = await unitLocation(tx, id, lot);
                    // A return goes back to the warehouse its lot was bought into.
                    const to =
                        house_id === null
                            ? {
                                  location_type: "WAREHOUSE" as const,
                                  location_id: lot.purchase.warehouse_id,
                              }
                            : { location_type: "HOUSE" as const, location_id: house_id };
                    const transfer = await tx.stockTransfer.create({
                        data: {
                            item_id: lot.item_id,
                            from_location_type: from.location_type,
                            from_location_id: from.location_id,
                            to_location_type: to.location_type,
                            to_location_id: to.location_id,
                            quantity: amount,
                            unit: lot.item.unit,
                            base_quantity: amount,
                            note: "Coded unit moved",
                            recorded_by_id: recorded_by_id ?? lot.purchase.recorded_by_id,
                            idempotency_key: `${idempotency_key}:transfer`,
                        },
                    });
                    for (const [direction, at] of [
                        ["OUT", from],
                        ["IN", to],
                    ] as const) {
                        await StockLedgerService.record(tx, {
                            item_id: lot.item_id,
                            quantity: amount,
                            direction,
                            reason: "TRANSFER",
                            ref_type: "TRANSFER",
                            ref_id: transfer.id,
                            location_type: at.location_type,
                            location_id: at.location_id,
                        });
                    }
                    transferId = transfer.id;
                }
            }

            return tx.stockHouseAllocation.create({
                data: {
                    stock_unit_id: id,
                    house_id,
                    type,
                    idempotency_key,
                    ...(transferId !== undefined && { stock_transfer_id: transferId }),
                },
            });
        }
    }
}

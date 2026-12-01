import prisma from "@lib/db";
import { AppError } from "@lib/app-error";
import { handlePrismaWriteError } from "@lib/prisma-errors";
import { toSkipTake, buildMeta } from "@lib/pagination";
import type { CreateAssetInput, ListAssetsQuery, UpdateAssetInput } from "@validators/asset.validator";
import { assetBook, bookFigures, dayDate, dayNo, paidByDay, postIdle, writeOffAsset } from "@lib/asset-book";
import { disposeUnitTx } from "@services/stock-unit.service";
import { Prisma } from "../../prisma/generated/prisma/client";
import { DAYS_PER_MONTH } from "@lib/asset-charge";

// Where the equipment sits now = its unit's latest move (null house = back in the warehouse).
const whereNow = {
    stock_unit: {
        select: {
            id: true,
            purchase_item: { select: { item: { select: { name: true } } } },
            houseAllocations: {
                orderBy: { occurred_at: "desc" as const },
                take: 1,
                select: { house: { select: { id: true, name: true } } },
            },
        },
    },
};

/** The asset row, locked for this transaction (status changes and charges serialise on it). */
async function lockAsset(tx: Prisma.TransactionClient, id: string) {
    await tx.$queryRaw`SELECT id FROM "Asset" WHERE id = ${id} FOR UPDATE`;
    const asset = await tx.asset.findUnique({ where: { id } });
    if (!asset) throw AppError.notFound("Asset");
    return asset;
}

type WithUnit = { stock_unit: { houseAllocations: { house: { id: string; name: string } | null }[] } };
const houseOf = (a: WithUnit) => a.stock_unit.houseAllocations[0]?.house ?? null;

export const AssetService = {
    async getAll(query: ListAssetsQuery) {
        const where = { ...(query.status !== undefined && { status: query.status }) };
        const [assets, total] = await Promise.all([
            prisma.asset.findMany({
                where,
                include: { depreciations: true, ...whereNow },
                orderBy: { created_at: "desc" },
                ...toSkipTake(query),
            }),
            prisma.asset.count({ where }),
        ]);
        return {
            assets: assets.map((a) => ({ ...a, book: bookFigures(a), house: houseOf(a) })),
            meta: buildMeta(total, query),
        };
    },

    async getById(id: string) {
        const asset = await prisma.asset.findUnique({
            where: { id },
            include: {
                stock_unit: {
                    include: {
                        purchase_item: { select: { item: { select: { name: true } } } },
                        houseAllocations: {
                            orderBy: { occurred_at: "desc" },
                            take: 1,
                            select: { house: { select: { id: true, name: true } } },
                        },
                    },
                },
                depreciations: { include: { batch: true }, orderBy: { computed_at: "desc" } },
            },
        });
        if (!asset) throw AppError.notFound("Asset");
        return { ...asset, book: bookFigures(asset), house: houseOf(asset) };
    },

    async create(data: CreateAssetInput) {
        const { farm_wide, ...rest } = data;
        // Idle counting starts at registration (or purchase, if later): old equipment registered today
        // doesn't dump a lump of idle cost for its past.
        const startDay = Math.max(dayNo(data.purchase_date), dayNo(new Date()));
        try {
            return await prisma.asset.create({
                data: { ...rest, ...(farm_wide !== undefined && { farm_wide }), idle_through: dayDate(startDay - 1) },
                include: { stock_unit: true },
            });
        } catch (err) {
            return handlePrismaWriteError(err);
        }
    },

    /**
     * Change the estimated life or the whole-farm flag. Only batches that haven't closed yet feel it:
     * the next charge re-spreads what's left (lib/asset-charge), closed batches' rows never change.
     */
    async update(id: string, data: UpdateAssetInput) {
        return prisma.$transaction(async (tx) => {
            const asset = await lockAsset(tx, id);
            if (asset.status === "DISPOSED") throw AppError.conflict("A disposed asset can't be changed.");
            if (data.useful_life_months !== undefined) {
                const { used } = await assetBook(tx, asset);
                const usedMonths = used.dividedBy(DAYS_PER_MONTH);
                if (usedMonths.gte(data.useful_life_months)) {
                    // Same rounding the web shows (book.used_months), so both ask for the same number.
                    const shown = usedMonths.toDecimalPlaces(1, Prisma.Decimal.ROUND_UP);
                    const least = shown.floor().plus(1);
                    throw AppError.conflict(
                        `This asset has already used ${shown.toString()} ${shown.eq(1) ? "month" : "months"} of its life, so its life must be at least ${least.toString()} months.`,
                    );
                }
            }
            return tx.asset.update({
                where: { id },
                data: {
                    ...(data.useful_life_months !== undefined && { useful_life_months: data.useful_life_months }),
                    ...(data.farm_wide !== undefined && { farm_wide: data.farm_wide }),
                },
            });
        });
    },

    /**
     * Hard delete -- a mis-created asset only (wrong StockUnit, duplicate). An asset
     * that has been depreciated against a batch carries cost history, so it is
     * RETIRED/DISPOSED via setStatus instead, keeping AssetDepreciation resolvable.
     * The unit itself is untouched either way: deleting the Asset frees its
     * stock_unit_id (@unique) so the same unit can be re-registered, and unblocks
     * StockUnitService.remove, which refuses while a linked asset exists.
     */
    async remove(id: string) {
        return prisma.$transaction(async (tx) => {
            // Locked, so a charge can't land between the check and the delete.
            const asset = await lockAsset(tx, id);
            if (asset.status === "DISPOSED") {
                throw AppError.conflict("A disposed asset can't be deleted: its write-off in Finance points at it.");
            }
            if ((await tx.assetDepreciation.count({ where: { asset_id: id } })) > 0) {
                throw AppError.conflict("This asset has already been charged, so it can't be deleted. Retire it instead.");
            }
            return tx.asset.delete({ where: { id } });
        });
    },

    /**
     * RETIRED pauses charging and can be undone. DISPOSED is final: the unpaid cost is written off to
     * Finance (writeOffAsset) and the QR unit is disposed with it. The row is locked first, so a retire
     * racing a dispose can't overwrite DISPOSED.
     */
    async setStatus(id: string, status: "ACTIVE" | "RETIRED" | "DISPOSED", actorId: string) {
        return prisma.$transaction(async (tx) => {
            const asset = await lockAsset(tx, id);
            if (asset.status === "DISPOSED") throw AppError.conflict("This asset is already disposed. Disposal is final.");
            if (status === "DISPOSED") {
                await writeOffAsset(tx, id, actorId);
                const unit = await tx.stockUnit.findUnique({ where: { id: asset.stock_unit_id }, select: { status: true } });
                if (unit && unit.status !== "DISPOSED" && unit.status !== "SOLD") await disposeUnitTx(tx, asset.stock_unit_id);
                return tx.asset.findUniqueOrThrow({ where: { id } });
            }
            if (status === "RETIRED") {
                if (asset.status === "RETIRED") return asset;
                return tx.asset.update({ where: { id }, data: { status, retired_at: new Date() } });
            }
            // Back from being put away: that time still aged it, so it's idle cost (days not already paid).
            if (asset.status === "RETIRED" && asset.retired_at) {
                const yesterday = dayNo(new Date()) - 1;
                const from = Math.max(dayNo(asset.retired_at), dayNo(asset.purchase_date));
                const days = Array.from({ length: Math.max(0, yesterday - from + 1) }, (_, k) => from + k);
                if (days.length > 0) await postIdle(tx, asset, days, await paidByDay(tx, id), yesterday);
            }
            return tx.asset.update({ where: { id }, data: { status, retired_at: null } });
        });
    },
};

import { Prisma } from "../../prisma/generated/prisma/client";
import { DAYS_PER_MONTH, lifeDays, nextCharge } from "./asset-charge";
import { EQUIPMENT_WRITE_OFF } from "./paid-at-create";

type Tx = Prisma.TransactionClient;
const D = (v: Prisma.Decimal | number | null | undefined) => new Prisma.Decimal(v ?? 0);

/** An asset's running totals: cost charged so far (batches + idle), days used, cost left. */
export async function assetBook(tx: Tx, asset: { id: string; purchase_cost: Prisma.Decimal }) {
    const sum = await tx.assetDepreciation.aggregate({
        where: { asset_id: asset.id },
        _sum: { amount: true, days: true },
    });
    const charged = D(sum._sum.amount);
    const remaining = Prisma.Decimal.max(D(asset.purchase_cost).minus(charged), 0);
    return { charged, used: D(sum._sum.days), remaining };
}

/**
 * Dispose an asset for good. Whatever cost hadn't reached a batch yet becomes a farm-level
 * "Equipment write-off" (batchless SHARED_CAPITAL expense) -- Finance counts it as a cost and
 * profit-split counts it as "not in batches". Already DISPOSED = nothing to do, so it can't write off
 * twice. Runs inside the caller's transaction.
 */
export async function writeOffAsset(tx: Tx, assetId: string, actorId: string) {
    // Lock the row so two disposes at once can't both see it ACTIVE (a no-op if the caller holds it).
    await tx.$queryRaw`SELECT id FROM "Asset" WHERE id = ${assetId} FOR UPDATE`;
    const asset = await tx.asset.findUnique({ where: { id: assetId } });
    if (!asset || asset.status === "DISPOSED") return;
    const { remaining } = await assetBook(tx, asset);
    if (remaining.gt(0)) {
        await tx.expense.create({
            data: {
                category: EQUIPMENT_WRITE_OFF,
                cost_type: "SHARED_CAPITAL",
                amount: remaining.toDecimalPlaces(2),
                date: new Date(),
                remarks: `${asset.name} disposed before it was paid off (asset ${asset.id.slice(0, 8)})`,
                recorded_by_id: actorId,
            },
        });
    }
    await tx.asset.update({ where: { id: assetId }, data: { status: "DISPOSED" } });
}

/** The figures the web shows, from rows already loaded (no query per asset). Money at 2 dp. */
export function bookFigures(asset: {
    purchase_cost: Prisma.Decimal;
    useful_life_months: number;
    depreciations: { amount: Prisma.Decimal; days: Prisma.Decimal; batch_id: string | null }[];
}) {
    const charged = asset.depreciations.reduce((t, d) => t.plus(d.amount), D(0));
    const used = asset.depreciations.reduce((t, d) => t.plus(d.days), D(0));
    const idle = asset.depreciations.filter((d) => d.batch_id === null).reduce((t, d) => t.plus(d.amount), D(0));
    const remaining = Prisma.Decimal.max(D(asset.purchase_cost).minus(charged), 0);
    return {
        charged: charged.toFixed(2),
        remaining: remaining.toFixed(2),
        idle: idle.toFixed(2),
        // Months of life used so far (batch days + idle days), one decimal, rounded up so the web and the
        // server agree on "its life must be more than this".
        used_months: used.dividedBy(DAYS_PER_MONTH).toDecimalPlaces(1, Prisma.Decimal.ROUND_UP).toString(),
        paid_off: remaining.isZero(),
        // What a month of use costs from now on (the rate for the life left).
        per_month: nextCharge({
            cost: D(asset.purchase_cost),
            life: lifeDays(asset.useful_life_months),
            charged,
            used,
            share: D(DAYS_PER_MONTH),
        }).toFixed(2),
    };
}

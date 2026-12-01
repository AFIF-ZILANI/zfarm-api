import { Prisma } from "../../prisma/generated/prisma/client";
import { nextCharge } from "./asset-charge";
import { EQUIPMENT_WRITE_OFF } from "./paid-at-create";

type Tx = Prisma.TransactionClient;
const D = (v: Prisma.Decimal | number | null | undefined) => new Prisma.Decimal(v ?? 0);

/** An asset's running totals: cost charged to batches so far, batches used (sum of shares), cost left. */
export async function assetBook(tx: Tx, asset: { id: string; purchase_cost: Prisma.Decimal }) {
    const sum = await tx.assetDepreciation.aggregate({
        where: { asset_id: asset.id },
        _sum: { amount: true, share: true },
    });
    const charged = D(sum._sum.amount);
    const remaining = Prisma.Decimal.max(D(asset.purchase_cost).minus(charged), 0);
    return { charged, used: D(sum._sum.share), remaining };
}

/**
 * Dispose an asset for good. Whatever cost hadn't reached a batch yet becomes a farm-level
 * "Equipment write-off" (batchless SHARED_CAPITAL expense) -- Finance counts it as a cost and
 * profit-split counts it as "not in batches". Already DISPOSED = nothing to do, so disposing the QR
 * unit and the asset can't write off twice. Runs inside the caller's transaction.
 */
export async function writeOffAsset(tx: Tx, assetId: string, actorId: string) {
    // Lock the row so two disposes at once can't both see it ACTIVE.
    await tx.$executeRaw`SELECT 1 FROM "Asset" WHERE id = ${assetId} FOR UPDATE`;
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

/** The figures the web shows, from rows already loaded (no query per asset). Money at 2 dp, batches trimmed. */
export function bookFigures(asset: {
    purchase_cost: Prisma.Decimal;
    useful_life_batches: number;
    depreciations: { amount: Prisma.Decimal; share: Prisma.Decimal }[];
}) {
    const charged = asset.depreciations.reduce((t, d) => t.plus(d.amount), D(0));
    const used = asset.depreciations.reduce((t, d) => t.plus(d.share), D(0));
    const remaining = Prisma.Decimal.max(D(asset.purchase_cost).minus(charged), 0);
    return {
        charged: charged.toFixed(2),
        remaining: remaining.toFixed(2),
        used: used.toDecimalPlaces(2).toString(),
        paid_off: remaining.isZero(),
        // What the next batch pays for a full share (farm-wide splits it across the batches running).
        per_batch: nextCharge({
            cost: D(asset.purchase_cost),
            life: asset.useful_life_batches,
            charged,
            used,
            share: D(1),
        }).toFixed(2),
    };
}

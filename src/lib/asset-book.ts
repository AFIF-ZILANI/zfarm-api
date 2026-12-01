import { Prisma } from "../../prisma/generated/prisma/client";

type Tx = Prisma.TransactionClient;
const D = (v: Prisma.Decimal | null | undefined) => new Prisma.Decimal(v ?? 0);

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

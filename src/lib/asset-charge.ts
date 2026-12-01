import { Prisma } from "../../prisma/generated/prisma/client";

type Decimal = Prisma.Decimal;

/**
 * What one closing batch pays for an asset. Worked out fresh from the asset's history each time
 * (charged so far, batches used so far), so editing the life re-spreads only what's left and a
 * paid-off asset costs 0. share = 1 for house equipment, 1/n for farm-wide split n ways.
 * The last fraction of life sweeps the remainder, so the total lands exactly on the cost.
 */
export function nextCharge(i: {
    cost: Decimal;
    life: number;
    charged: Decimal;
    used: Decimal;
    share: Decimal;
}): Decimal {
    const remaining = i.cost.minus(i.charged);
    if (remaining.lte(0)) return new Prisma.Decimal(0);
    const left = new Prisma.Decimal(i.life).minus(i.used);
    const rate = left.gt(i.share) ? remaining.dividedBy(left) : remaining;
    return Prisma.Decimal.min(rate.times(i.share), remaining).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

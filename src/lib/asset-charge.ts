import { Prisma } from "../../prisma/generated/prisma/client";

type Decimal = Prisma.Decimal;

/** A month of equipment life in days (365.25 / 12). Life is entered in months, charged by the day. */
export const DAYS_PER_MONTH = 30.4375;
export const lifeDays = (months: number) => months * DAYS_PER_MONTH;

/**
 * What a stretch of days costs an asset (a batch's days, or idle days). Worked out fresh from the asset's
 * history each time (charged so far, days used so far, both in life days), so editing the life re-spreads
 * only what's left and a paid-off asset costs 0. share = the days being charged.
 * The last share of life sweeps the remainder, so the total lands exactly on the cost (house or farm-wide).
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
    // Last share of life (whole or a farm-wide fraction): take everything left, or a split asset
    // would shave a fraction off the tail forever and never reach the cost.
    if (left.lte(i.share)) return remaining.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const charge = remaining.dividedBy(left).times(i.share);
    return Prisma.Decimal.min(charge, remaining).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

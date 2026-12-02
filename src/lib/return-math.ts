import { Prisma } from "../../prisma/generated/prisma/client";

/** What `qty` of a sale line coming back is worth: the line's net unit price, scaled by the sale's own discount
 * (sale total ÷ sum of line totals), to 2 places. The return that empties a sale credits what's left instead, so
 * rounding here never adds up to more than the total. */
export function lineCredit(p: {
    lineTotal: Prisma.Decimal;
    lineQty: Prisma.Decimal;
    qty: Prisma.Decimal;
    saleTotal: Prisma.Decimal;
    linesSum: Prisma.Decimal;
}): Prisma.Decimal {
    if (p.linesSum.isZero()) return new Prisma.Decimal(0);
    return p.qty
        .times(p.lineTotal)
        .dividedBy(p.lineQty)
        .times(p.saleTotal)
        .dividedBy(p.linesSum)
        .toDecimalPlaces(2);
}

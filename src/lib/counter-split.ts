import { Prisma } from "../../prisma/generated/prisma/client";
import { AppError } from "@lib/app-error";
import { computeDiscount } from "@lib/discount";

export type Discount = { type: "FLAT" | "PERCENT"; value: number };
/** One sale of a counter basket. `subtotal` = its lines' totals, each already net of the line's own discount. */
export type BillPart = { key: "CODED" | "STOCK"; subtotal: Prisma.Decimal };
export type BillShare = {
    key: BillPart["key"];
    /** This sale's own whole-sale discount, ready for CreateSaleInput. */
    discount: Discount | undefined;
    net: Prisma.Decimal;
    paid: Prisma.Decimal;
};

/**
 * A basket with a QR sale and a stock sale is one bill to the customer but two sales in the books. This shares the
 * bill's discount and the payment between them: a percent discount is the same percent on each sale; a flat one is
 * split in proportion to subtotals, rounded to the cent, the remainder on the last sale; the payment fills the sales
 * in the order given, each up to its own net.
 */
export function splitBill(
    parts: BillPart[],
    discount: Discount | undefined,
    paid: Prisma.Decimal,
): BillShare[] {
    const whole = parts.reduce((sum, p) => sum.plus(p.subtotal), new Prisma.Decimal(0));
    // Same rules as a sale's own discount: a flat one can't exceed the bill, a percent can't pass 100.
    if (discount) computeDiscount(whole, discount.type, discount.value, "Bill");

    let flatLeft = new Prisma.Decimal(discount?.type === "FLAT" ? discount.value : 0);
    const shares = parts.map((p, i): Omit<BillShare, "paid"> => {
        if (!discount) return { key: p.key, discount: undefined, net: p.subtotal };
        if (discount.type === "PERCENT") {
            const off = computeDiscount(p.subtotal, "PERCENT", discount.value, "Bill");
            return { key: p.key, discount, net: p.subtotal.minus(off).toDecimalPlaces(2) };
        }
        const last = i === parts.length - 1;
        const share = last
            ? flatLeft
            : new Prisma.Decimal(discount.value).times(p.subtotal).dividedBy(whole).toDecimalPlaces(2);
        flatLeft = flatLeft.minus(share);
        return {
            key: p.key,
            discount: { type: "FLAT", value: share.toNumber() },
            net: p.subtotal.minus(share),
        };
    });

    const owed = shares.reduce((sum, s) => sum.plus(s.net), new Prisma.Decimal(0));
    if (paid.greaterThan(owed)) throw AppError.badRequest("paid_amount cannot exceed the sale total");
    let left = paid;
    return shares.map((s) => {
        const take = Prisma.Decimal.min(left, s.net);
        left = left.minus(take);
        return { ...s, paid: take };
    });
}

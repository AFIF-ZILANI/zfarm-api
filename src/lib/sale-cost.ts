import { Prisma } from "../../prisma/generated/prisma/client";
import { getItemAvgCosts } from "@lib/stock-value";
import { chargeRatios, landedTotal } from "@lib/purchase-charges";

/** What bought stock leaving on a sale line cost: its base quantity at the item's landed average cost. Null when
 * the item has never been bought, so the cost is unknown (not zero). */
export async function stockLineCost(
    item_id: string,
    baseQty: Prisma.Decimal,
): Promise<Prisma.Decimal | null> {
    const avg = (await getItemAvgCosts([item_id])).get(item_id);
    return avg ? avg.times(baseQty).toDecimalPlaces(2) : null;
}

/** What one scanned-out bottle cost: its lot's landed total split over the lot's bottles. The lot's own bottle
 * count (unit_count) when it has one, so a lot only part-bound so far isn't over-costed; else the units bound. */
export async function bottleCost(
    tx: Prisma.TransactionClient,
    stock_unit_id: string,
): Promise<Prisma.Decimal> {
    const { purchase_item: lot } = await tx.stockUnit.findUniqueOrThrow({
        where: { id: stock_unit_id },
        select: {
            purchase_item: {
                select: { id: true, purchase_id: true, total_price: true, unit_count: true },
            },
        },
    });
    if (!lot) return new Prisma.Decimal(0);
    const bottles = lot.unit_count
        ? lot.unit_count
        : await tx.stockUnit.count({ where: { purchase_item_id: lot.id } });
    const ratios = await chargeRatios([lot.purchase_id]);
    return landedTotal(lot, ratios).dividedBy(bottles).toDecimalPlaces(2);
}

import prisma from "@lib/db";
import type { Prisma } from "../../prisma/generated/prisma/client";

/** The price (and the unit it was in) each item last sold at, to prefill the counter's price. Newest sale first,
 * cancelled sales ignored; an item never sold is absent.
 * ponytail: reads every line of these items to take the newest -- fine at this farm's volume; use DISTINCT ON in SQL
 * if sale history grows into the hundreds of thousands. */
export async function lastPrices(
    item_ids: string[],
): Promise<Map<string, { unit_price: Prisma.Decimal; unit: string | null }>> {
    if (item_ids.length === 0) return new Map();
    const rows = await prisma.saleItem.findMany({
        where: { item_id: { in: item_ids }, sale: { status: { not: "CANCELLED" } } },
        orderBy: [{ sale: { sale_date: "desc" } }, { sale: { created_at: "desc" } }],
        distinct: ["item_id"],
        select: { item_id: true, unit_price: true, unit: true },
    });
    return new Map(rows.map((r) => [r.item_id, { unit_price: r.unit_price, unit: r.unit }]));
}

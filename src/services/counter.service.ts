import prisma from "@lib/db";
import type { StockUnitStatus } from "../../prisma/generated/prisma/client";
import { AppError } from "@lib/app-error";
import { unitAmount } from "@lib/coded-stock";
import { lastPrices } from "@lib/last-price";
import { bottleCost } from "@lib/sale-cost";
import { getItemAvgCosts } from "@lib/stock-value";
import { SaleService } from "@services/sale.service";

/** What the phone's counter screens read. Managers see the purchase cost of what they sell (so a price isn't set
 *  below it) and nothing else new: no profit, balances or supplier data. */

export type LastPrice = { unit_price: string; unit: string | null } | null;

export type CounterUnit = {
    id: string;
    status: StockUnitStatus;
    item_id: string;
    item_name: string;
    /** The item's base unit, which `size` is in. */
    unit: string;
    /** How much is in this bottle, in the base unit. */
    size: string;
    /** What this bottle cost (landed), 2 dp. */
    cost: string;
    last_price: LastPrice;
};

export type CounterStockItem = {
    item_id: string;
    name: string;
    base_unit: string;
    /** In the base unit, in the warehouse asked about. */
    available: string;
    /** Units it can be sold in; the base unit first, factor "1". */
    units: { unit: string; factor_to_base: string }[];
    /** Landed average cost per base unit; null when the item has never been bought (unknown, not zero). */
    cost_per_base: string | null;
    last_price: LastPrice;
};

const price = (p: { unit_price: { toFixed(n: number): string }; unit: string | null } | undefined): LastPrice =>
    p ? { unit_price: p.unit_price.toFixed(2), unit: p.unit } : null;

export const CounterService = {
    /** The scan lookup: what this bottle is, how big, what it cost, what the item last sold at. */
    async unit(id: string): Promise<CounterUnit> {
        const unit = await prisma.stockUnit.findUnique({
            where: { id },
            include: { purchase_item: { include: { item: true } } },
        });
        if (!unit) {
            const detail = "This code isn't in the system";
            throw new AppError({ message: detail, status: 404, detail });
        }
        const lot = unit.purchase_item;
        if (!lot) throw AppError.conflict("This pack isn't linked to a purchase yet");
        const [size, cost, last] = await prisma.$transaction(async (tx) => [
            await unitAmount(tx, unit.id, lot),
            await bottleCost(tx, unit.id),
            (await lastPrices([lot.item_id])).get(lot.item_id),
        ] as const);
        return {
            id: unit.id,
            status: unit.status,
            item_id: lot.item_id,
            item_name: lot.item.name,
            unit: lot.item.unit,
            size: size.toString(),
            cost: cost.toFixed(2),
            last_price: price(last),
        };
    },

    /** Bought-stock items with a balance in this warehouse, for the "add stock item" picker. */
    async stockItems(warehouse_id: string): Promise<CounterStockItem[]> {
        const sellable = await SaleService.sellable({ kind: "STOCK", warehouse_id });
        const ids = sellable.map((r) => r.item_id);
        const [items, costs, last] = await Promise.all([
            prisma.item.findMany({
                where: { id: { in: ids } },
                orderBy: { name: "asc" },
                select: {
                    id: true,
                    name: true,
                    unit: true,
                    itemUnits: {
                        select: { unit: true, factor_to_base: true, is_purchasable: true, is_usable: true },
                    },
                },
            }),
            getItemAvgCosts(ids),
            lastPrices(ids),
        ]);
        const available = new Map(sellable.map((r) => [r.item_id, String(r.available)]));
        return items.map((item) => ({
            item_id: item.id,
            name: item.name,
            base_unit: item.unit,
            available: available.get(item.id)!,
            units: [
                { unit: item.unit, factor_to_base: "1" },
                ...item.itemUnits
                    .filter((u) => u.unit !== item.unit && (u.is_purchasable || u.is_usable))
                    .map((u) => ({ unit: u.unit, factor_to_base: u.factor_to_base.toString() })),
            ],
            cost_per_base: costs.get(item.id)?.toDecimalPlaces(4).toString() ?? null,
            last_price: price(last.get(item.id)),
        }));
    },
};

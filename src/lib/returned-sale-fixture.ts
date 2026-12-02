// Helpers for tests that need a sale with part of it returned, built through the real services. Not imported by app code.
import prisma from "@lib/db";
import { SaleService } from "@services/sale.service";
import { SaleReturnService } from "@services/sale-return.service";
import { createSaleReturnSchema } from "@validators/sale-return.validator";
import { seedStock, sharedWarehouseId } from "@lib/test-fixtures";

/**
 * Five bags at 180 (total 900) sold on `date`, `paid` of it paid into `account` the same day. Then one bag
 * (credit 180) comes back on `return_date`: the paid money beyond what was owed goes back as a REFUND from
 * `account`, or is kept as the customer's ADVANCE (needs a customer). `cost` sets what the five bags cost
 * the farm before the return, so the return takes a fifth of it back.
 */
export async function makeReturnedSale(f: {
    actor: string;
    account: string;
    date: Date;
    return_date?: Date;
    paid?: number;
    how?: "REFUND" | "ADVANCE";
    customer_id?: string;
    batch_id?: string;
    cost?: number;
}) {
    const item = await prisma.item.create({
        data: {
            name: `Returned ${crypto.randomUUID()}`,
            normalized_key: `returned ${crypto.randomUUID()}`,
            category: "OTHER",
            unit: "BAG",
        },
    });
    const warehouse_id = await sharedWarehouseId();
    await seedStock(item.id, warehouse_id, 10);
    const sale = await SaleService.create({
        kind: "STOCK",
        sale_date: f.date,
        warehouse_id,
        paid_amount: f.paid ?? 900,
        ...(f.paid !== 0 && { paid_to_instrument_id: f.account }),
        recorded_by_id: f.actor,
        ...(f.customer_id !== undefined && { customer_id: f.customer_id }),
        ...(f.batch_id !== undefined && { batch_id: f.batch_id }),
        items: [{ item_id: item.id, quantity: 5, unit: "BAG", unit_price: 180 }],
    } as never);
    const line = sale!.items[0]!;
    if (f.cost !== undefined)
        await prisma.saleItem.update({ where: { id: line.id }, data: { cost_total: f.cost } });
    await SaleReturnService.create(
        sale!.id,
        createSaleReturnSchema.parse({
            return_date: f.return_date ?? f.date,
            reason: "Came back",
            lines: [{ sale_item_id: line.id, quantity: 1 }],
            money_back:
                f.how === "ADVANCE"
                    ? { how: "ADVANCE" }
                    : { how: "REFUND", instrument_id: f.account },
        }),
        f.actor,
    );
    return sale!.id;
}

/** Removes these sales with everything a return left behind: lines, returns, the advance they kept, payments,
 * stock and the throwaway items. The caller removes the customer, account and actor after. */
export async function cleanReturnedSales(sale_ids: string[]) {
    const returns = await prisma.saleReturn.findMany({
        where: { sale_id: { in: sale_ids } },
        select: { advance_payment_id: true },
    });
    const advances = returns.flatMap((r) => (r.advance_payment_id ? [r.advance_payment_id] : []));
    const items = await prisma.saleItem.findMany({
        where: { sale_id: { in: sale_ids } },
        select: { item_id: true },
    });
    const item_ids = [...new Set(items.map((i) => i.item_id))];
    await prisma.saleReturnItem.deleteMany({
        where: { sale_return: { sale_id: { in: sale_ids } } },
    });
    await prisma.saleReturn.deleteMany({ where: { sale_id: { in: sale_ids } } });
    await prisma.payment.deleteMany({
        where: { OR: [{ ref_id: { in: sale_ids } }, { customer_payment_id: { in: advances } }] },
    });
    await prisma.customerPayment.deleteMany({ where: { id: { in: advances } } });
    await prisma.saleItem.deleteMany({ where: { sale_id: { in: sale_ids } } });
    await prisma.sale.deleteMany({ where: { id: { in: sale_ids } } });
    await prisma.stockLedger.deleteMany({ where: { item_id: { in: item_ids } } });
    await prisma.item.deleteMany({ where: { id: { in: item_ids } } });
}

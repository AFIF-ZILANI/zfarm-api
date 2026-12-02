// Helpers for tests that need a sale with part of it returned, built through the real services. Not imported by app code.
import prisma from "@lib/db";
import { SaleService } from "@services/sale.service";
import { SaleReturnService } from "@services/sale-return.service";
import { CustomerPaymentService } from "@services/customer-payment.service";
import { receiveInput } from "@validators/customer-payment.validator";
import { createSaleReturnSchema } from "@validators/sale-return.validator";
import { seedStock, sharedWarehouseId } from "@lib/test-fixtures";

type Sold = {
    actor: string;
    account: string;
    date: Date;
    paid?: number;
    customer_id?: string;
    batch_id?: string;
    cost?: number;
};

/** Five bags at 180 (total 900), `paid` (900 unless said) of it paid into the account the same day. */
async function sellFiveBags(f: Sold) {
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
    return { sale_id: sale!.id, line_id: line.id };
}

/** `bags` of the sale's line come back (180 credit each) on `return_date`, the money beyond what was owed going
 * back as a REFUND from `account` or kept as the customer's ADVANCE. */
function returnBags(
    f: { actor: string; account: string; how?: "REFUND" | "ADVANCE" },
    sold: { sale_id: string; line_id: string },
    bags: number,
    return_date: Date,
) {
    return SaleReturnService.create(
        sold.sale_id,
        createSaleReturnSchema.parse({
            return_date,
            reason: "Came back",
            lines: [{ sale_item_id: sold.line_id, quantity: bags }],
            money_back:
                f.how === "ADVANCE"
                    ? { how: "ADVANCE" }
                    : { how: "REFUND", instrument_id: f.account },
        }),
        f.actor,
    );
}

/**
 * Five bags at 180 (total 900) sold on `date`, `paid` of it paid into `account` the same day. Then one bag
 * (credit 180) comes back on `return_date`: the paid money beyond what was owed goes back as a REFUND from
 * `account`, or is kept as the customer's ADVANCE (needs a customer). `cost` sets what the five bags cost
 * the farm before the return, so the return takes a fifth of it back.
 */
export async function makeReturnedSale(
    f: Sold & { return_date?: Date; how?: "REFUND" | "ADVANCE" },
) {
    const sold = await sellFiveBags(f);
    await returnBags(f, sold, 1, f.return_date ?? f.date);
    return sold.sale_id;
}

/**
 * A customer's sale of 900 that still owes 200 although money was given back on it: 300 paid when sold and 200
 * received later (500 paid, 400 owed), three bags (540) come back so 140 of what was paid is refunded, then the
 * 200 receipt is removed as entered by mistake. The only way a refunded sale ends up owing: 900 - 540 - (300 - 140).
 */
export async function makeOwingAfterRefund(f: {
    actor: string;
    account: string;
    date: Date;
    customer_id: string;
}) {
    const sold = await sellFiveBags({ ...f, paid: 300 });
    const receipt = await CustomerPaymentService.receive(f.customer_id, {
        ...receiveInput.parse({ amount: 200, payment_date: f.date, instrument_id: f.account }),
        recorded_by_id: f.actor,
    });
    await returnBags(f, sold, 3, f.date);
    await CustomerPaymentService.remove(f.customer_id, receipt!.id, "Entered twice", f.actor);
    return sold.sale_id;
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

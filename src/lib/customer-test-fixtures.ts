import prisma from "@lib/db";
import { purgeAuditLog } from "@lib/test-fixtures";

export { makeAccount, makeProfile } from "@lib/supplier-test-fixtures";

const mobile = () => `+880${Math.floor(1e9 + Math.random() * 8e9)}`;

export async function makeCustomer(over: Record<string, unknown> = {}) {
    const p = await prisma.profiles.create({
        data: { name: "Test Customer", mobile: mobile(), role: "CUSTOMER" },
    });
    return (await prisma.customers.create({ data: { profile_id: p.id, ...over } })).id;
}

/** A sale with no lines, stored the way SaleService.create stores it: nothing paid on the row. */
export async function makeSale(
    customer_id: string,
    recorded_by_id: string,
    total: number,
    sale_date: Date,
) {
    return (
        await prisma.sale.create({
            data: {
                customer_id,
                sale_date,
                total,
                paid_amount: 0,
                due_amount: total,
                recorded_by_id,
            },
        })
    ).id;
}

/** A bird sale on a batch of its own, which cleanCustomers removes with it. */
export async function makeBirdSale(
    customer_id: string,
    recorded_by_id: string,
    total: number,
    sale_date: Date,
) {
    const batch = await prisma.batches.create({
        data: {
            batch_code: `CP-${crypto.randomUUID()}`,
            breed: "CLASSIC",
            expected_selling_date: sale_date,
            initial_chick_count: 10,
        },
    });
    return (
        await prisma.birdSale.create({
            data: {
                batch_id: batch.id,
                customer_id,
                sale_date,
                grade: "HIGH",
                birds_count: 1,
                dholta_in_g: 0,
                total_katha: 1,
                total_weight: 1,
                net_weight: 1,
                price_per_kg: total,
                total_amount: total,
                paid_amount: 0,
                due_amount: total,
                recorded_by_id,
            },
        })
    ).id;
}

export async function cleanCustomers(f: {
    customers: string[];
    accounts: string[];
    profiles: string[];
}) {
    const where = { customer_id: { in: f.customers } };
    const [sales, birdSales] = await Promise.all([
        prisma.sale.findMany({ where, select: { id: true } }),
        prisma.birdSale.findMany({ where, select: { id: true, batch_id: true } }),
    ]);
    const bills = [...sales, ...birdSales].map((b) => b.id);
    await prisma.payment.deleteMany({
        where: {
            OR: [
                { ref_id: { in: [...bills, ...f.customers] } },
                { from_instrument_id: { in: f.accounts } },
                { to_instrument_id: { in: f.accounts } },
            ],
        },
    });
    await prisma.customerPayment.deleteMany({ where });
    await prisma.sale.deleteMany({ where: { id: { in: sales.map((s) => s.id) } } });
    await prisma.birdSale.deleteMany({ where: { id: { in: birdSales.map((s) => s.id) } } });
    await prisma.batches.deleteMany({ where: { id: { in: birdSales.map((s) => s.batch_id) } } });
    const rows = await prisma.customers.findMany({
        where: { id: { in: f.customers } },
        select: { profile_id: true },
    });
    await prisma.customers.deleteMany({ where: { id: { in: f.customers } } });
    await prisma.paymentInstrument.deleteMany({ where: { id: { in: f.accounts } } });
    await purgeAuditLog({ where: { changed_by_id: { in: f.profiles } } });
    await prisma.profiles.deleteMany({
        where: { id: { in: [...f.profiles, ...rows.map((r) => r.profile_id)] } },
    });
}

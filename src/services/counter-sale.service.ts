import { createHash } from "node:crypto";
import prisma from "@lib/db";
import { Prisma } from "../../prisma/generated/prisma/client";
import { AppError } from "@lib/app-error";
import { findByClientKey } from "@lib/client-key";
import { splitBill, type BillPart } from "@lib/counter-split";
import { handlePrismaWriteError } from "@lib/prisma-errors";
import { saleMoney } from "@lib/sale-money";
import { SaleService, lineTotal, priceLaterRefusal, isPricePending } from "@services/sale.service";
import { recordAdvanceIn } from "@services/customer-payment.service";
import { requirePaidInstrument } from "@lib/paid-at-create";
import { SaleScanService } from "@services/sale-scan.service";
import type { CounterSaleInput } from "@validators/counter.validator";

export type CounterSaleResult = {
    sales: { id: string; kind: "CODED" | "STOCK"; total: string; paid: string; due: string }[];
    /** Quantity times unit price, before any discount. */
    subtotal: string;
    /** Every discount, line and bill: subtotal minus total. */
    discount: string;
    total: string;
    paid: string;
    due: string;
    bottles: number;
};

export type CounterSaleRow = {
    id: string;
    kind: "CODED" | "STOCK";
    sale_date: Date;
    customer_name: string | null;
    total: string;
    paid: string;
    due: string;
    status: "ACTIVE" | "CANCELLED";
    /** A QR sale with packs still to scan out. */
    waiting_scan: boolean;
    /** Saved with lines still to price: its total is the priced lines only. */
    price_pending: boolean;
};

export type CounterSaleDetail = CounterSaleRow & {
    discount_type: string | null;
    discount_value: string | null;
    lines: {
        id: string;
        item_name: string;
        quantity: string;
        unit: string | null;
        unit_price: string;
        discount_type: string | null;
        discount_value: string | null;
        total_price: string;
        scanned: number;
        price_pending: boolean;
    }[];
    /** Money received on the sale, with the farm account it went into. */
    payments: { date: Date; amount: string; account: string | null }[];
};

const D = (n: number | string) => new Prisma.Decimal(n);
const tail = (id: string) => `…${id.slice(-7)}`;

/** The second sale of a basket needs its own unique client_key; derived so a resend finds it again. */
const deriveKey = (key: string) => {
    const h = createHash("sha256").update(`${key}:stock`).digest("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

const UNIT_REASON: Partial<Record<string, string>> = {
    SOLD: "Already sold",
    IN_USE: "This pack has been opened",
};

/** Every scanned bottle must still be sealed and of its line's item. Collects all that aren't, so the phone can
 *  show them together. (scanIn checks again inside the transaction: this is the friendly, complete answer.) */
async function checkBottles(lines: CounterSaleInput["qr_lines"]) {
    const ids = lines.flatMap((l) => l.stock_unit_ids);
    const units = await prisma.stockUnit.findMany({
        where: { id: { in: ids } },
        select: {
            id: true,
            status: true,
            purchase_item: { select: { item_id: true, item: { select: { name: true } } } },
        },
    });
    const byId = new Map(units.map((u) => [u.id, u]));
    const items = await prisma.item.findMany({
        where: { id: { in: lines.map((l) => l.item_id) } },
        select: { id: true, name: true },
    });
    const wanted = new Map(items.map((i) => [i.id, i.name]));
    const bad: { id: string; name: string; reason: string }[] = [];
    for (const line of lines) {
        for (const id of line.stock_unit_ids) {
            const u = byId.get(id);
            const expected = wanted.get(line.item_id) ?? "this item";
            const name = u?.purchase_item?.item.name ?? expected;
            if (!u) bad.push({ id, name, reason: "This code isn't in the system" });
            else if (u.status !== "BOUND")
                bad.push({
                    id,
                    name,
                    reason: UNIT_REASON[u.status] ?? `This pack is ${u.status.toLowerCase().replace("_", " ")}`,
                });
            else if (u.purchase_item?.item_id !== line.item_id)
                bad.push({ id, name, reason: `This is ${name}, not ${expected}` });
        }
    }
    if (bad.length)
        throw AppError.conflict(bad.map((b) => `${b.name} ${tail(b.id)}: ${b.reason}`).join("; "), {
            bottles: bad.map(({ id, reason }) => ({ id, reason })),
        });
}

const rowSelect = {
    id: true,
    kind: true,
    sale_date: true,
    status: true,
    total: true,
    discount_type: true,
    discount_value: true,
    customer: { select: { profile: { select: { name: true } } } },
    items: {
        select: {
            id: true,
            quantity: true,
            returned_quantity: true,
            unit: true,
            unit_price: true,
            discount_type: true,
            discount_value: true,
            total_price: true,
            item: { select: { name: true } },
        },
    },
} satisfies Prisma.SaleSelect;
type RowSale = Prisma.SaleGetPayload<{ select: typeof rowSelect }>;

/** The list/detail row for these sales, and each line's scanned count (needed for detail too). Money is the true
 *  paid and due (lib/sale-money.ts), never the stored snapshot. */
async function rowsFor(sales: RowSale[]) {
    const [money, scans] = await Promise.all([
        saleMoney(prisma, sales.map((s) => s.id)),
        prisma.stockUnit.groupBy({
            by: ["sale_item_id"],
            where: { sale_item_id: { in: sales.flatMap((s) => s.items.map((l) => l.id)) } },
            _count: { _all: true },
        }),
    ]);
    const scanned = new Map(scans.map((c) => [c.sale_item_id, c._count._all]));
    return sales.map((s) => ({
        sale: s,
        scanned,
        row: {
            id: s.id,
            kind: s.kind as "CODED" | "STOCK",
            sale_date: s.sale_date,
            customer_name: s.customer?.profile.name ?? null,
            total: s.total.toFixed(2),
            paid: money.get(s.id)!.paid.toFixed(2),
            due: money.get(s.id)!.due.toFixed(2),
            status: s.status,
            price_pending: isPricePending(s),
            waiting_scan:
                s.kind === "CODED" &&
                s.status === "ACTIVE" &&
                s.items.some(
                    (l) => (scanned.get(l.id) ?? 0) < l.quantity.minus(l.returned_quantity).toNumber(),
                ),
        } satisfies CounterSaleRow,
    }));
}

/** The bill for sales already saved: used for the response and for a resend. */
async function resultFor(ids: string[]): Promise<CounterSaleResult> {
    const sales = await prisma.sale.findMany({
        where: { id: { in: ids } },
        include: { items: { select: { quantity: true, unit_price: true } } },
    });
    const ordered = ids.map((id) => sales.find((s) => s.id === id)!);
    const money = await saleMoney(prisma, ids);
    const sum = (f: (s: (typeof ordered)[number]) => Prisma.Decimal) =>
        ordered.reduce((acc, s) => acc.plus(f(s)), D(0));
    const gross = sum((s) => s.items.reduce((a, l) => a.plus(l.quantity.times(l.unit_price)), D(0)));
    const total = sum((s) => s.total);
    const paid = sum((s) => money.get(s.id)!.paid);
    return {
        sales: ordered.map((s) => ({
            id: s.id,
            kind: s.kind as "CODED" | "STOCK",
            total: s.total.toFixed(2),
            paid: money.get(s.id)!.paid.toFixed(2),
            due: money.get(s.id)!.due.toFixed(2),
        })),
        subtotal: gross.toFixed(2),
        discount: gross.minus(total).toFixed(2),
        total: total.toFixed(2),
        paid: paid.toFixed(2),
        due: sum((s) => money.get(s.id)!.due).toFixed(2),
        bottles: await prisma.stockUnit.count({ where: { sale_item: { sale_id: { in: ids } } } }),
    };
}

export const CounterSaleService = {
    /**
     * Save a counter basket: one QR sale and/or one stock sale, the scanned bottles taken out, the payment recorded,
     * all in one transaction -- if anything is refused, nothing is saved. A resend with the same client_key returns the
     * bill that attempt already saved.
     */
    async create(input: CounterSaleInput, actor_id: string): Promise<CounterSaleResult> {
        const lookup = async () => {
            const first = await prisma.sale.findUnique({ where: { client_key: input.client_key } });
            if (!first) return null;
            const second = await prisma.sale.findUnique({
                where: { client_key: deriveKey(input.client_key) },
            });
            return resultFor([first.id, ...(second ? [second.id] : [])]);
        };
        try {
            return await findByClientKey(lookup, () => save(input, actor_id));
        } catch (err) {
            return handlePrismaWriteError(err);
        }
    },

    /** This manager's sales of the last 30 days, newest first. */
    async recent(actor_id: string): Promise<CounterSaleRow[]> {
        const since = new Date(Date.now() - 30 * 86_400_000);
        const sales = await prisma.sale.findMany({
            where: { recorded_by_id: actor_id, sale_date: { gte: since } },
            select: rowSelect,
            orderBy: [{ sale_date: "desc" }, { created_at: "desc" }],
        });
        return (await rowsFor(sales)).map((r) => r.row);
    },

    /** One of this manager's own sales, read-only. No cost anywhere in it. */
    async detail(id: string, actor_id: string): Promise<CounterSaleDetail> {
        const sale = await prisma.sale.findFirst({
            where: { id, recorded_by_id: actor_id },
            select: rowSelect,
        });
        if (!sale) throw AppError.notFound("Sale");
        const { row, scanned } = (await rowsFor([sale]))[0]!;
        const payments = await prisma.payment.findMany({
            where: { ref_type: "SALE", ref_id: id },
            include: { to_instrument: { select: { label: true } } },
            orderBy: [{ payment_date: "asc" }, { created_at: "asc" }],
        });
        return {
            ...row,
            discount_type: sale.discount_type,
            discount_value: sale.discount_value?.toFixed(2) ?? null,
            lines: sale.items.map((l) => ({
                id: l.id,
                price_pending: sale.status === "ACTIVE" && l.unit_price.isZero(),
                item_name: l.item.name,
                quantity: l.quantity.toString(),
                unit: l.unit,
                unit_price: l.unit_price.toFixed(2),
                discount_type: l.discount_type,
                discount_value: l.discount_value?.toFixed(2) ?? null,
                total_price: l.total_price.toFixed(2),
                scanned: scanned.get(l.id) ?? 0,
            })),
            payments: payments.map((p) => ({
                date: p.payment_date,
                amount: p.amount.toFixed(2),
                account: p.to_instrument?.label ?? null,
            })),
        };
    },
};

async function save(input: CounterSaleInput, actor_id: string): Promise<CounterSaleResult> {
    const { qr_lines, stock_lines } = input;
    const bottleIds = qr_lines.flatMap((l) => l.stock_unit_ids);
    if (new Set(bottleIds).size !== bottleIds.length)
        throw AppError.badRequest("A pack is on the basket twice");
    if (new Set(qr_lines.map((l) => l.item_id)).size !== qr_lines.length)
        throw AppError.badRequest("Each QR item can be on the basket once -- add its packs to one line");

    // Price later: unpriced lines go to the sale unpriced; the money taken is the customer's advance.
    const pending = [...qr_lines, ...stock_lines].some((l) => l.unit_price === undefined);
    if (pending) {
        const refusal = priceLaterRefusal({
            customer_id: input.customer_id,
            discount_type: input.discount?.type,
        });
        if (refusal) throw refusal;
    }
    const lineInput = (l: {
        unit_price?: number | undefined;
        discount?: { type: "FLAT" | "PERCENT"; value: number } | undefined;
    }) => ({
        ...(l.unit_price !== undefined && { unit_price: l.unit_price }),
        ...(l.discount && { discount_type: l.discount.type, discount_value: l.discount.value }),
    });
    const qrItems = qr_lines.map((l) => ({
        item_id: l.item_id,
        quantity: l.stock_unit_ids.length,
        ...lineInput(l),
    }));
    const stockItems = stock_lines.map((l) => ({
        item_id: l.item_id,
        unit: l.unit,
        quantity: l.quantity,
        ...lineInput(l),
    }));
    const subtotalOf = (items: typeof qrItems | typeof stockItems) =>
        items.reduce(
            (sum, l, i) => sum.plus(lineTotal({ ...l, unit_price: l.unit_price ?? 0 }, `Line ${i + 1}`)),
            D(0),
        );
    const parts: BillPart[] = [
        ...(qrItems.length ? [{ key: "CODED" as const, subtotal: subtotalOf(qrItems) }] : []),
        ...(stockItems.length ? [{ key: "STOCK" as const, subtotal: subtotalOf(stockItems) }] : []),
    ];
    const paid = D(input.paid_amount);
    const shares = splitBill(parts, input.discount, pending ? D(0) : paid);
    const total = shares.reduce((sum, s) => sum.plus(s.net), D(0));
    if (pending) requirePaidInstrument(paid, input.paid_to_instrument_id, "paid_to_instrument_id", "SALE");
    if (paid.lessThan(total) && input.customer_id === undefined)
        throw AppError.badRequest("Choose the customer: something is still due", {
            fields: { customer_id: "Choose the customer: something is still due" },
        });

    await checkBottles(qr_lines);

    const ids = await prisma.$transaction(async (tx) => {
        const written: string[] = [];
        for (const share of shares) {
            const common = {
                sale_date: input.sale_date,
                recorded_by_id: actor_id,
                paid_amount: share.paid.toNumber(),
                // The first sale carries the basket's key, the second a key derived from it.
                client_key: written.length === 0 ? input.client_key : deriveKey(input.client_key),
                ...(input.customer_id !== undefined && { customer_id: input.customer_id }),
                ...(share.discount && {
                    discount_type: share.discount.type,
                    discount_value: share.discount.value,
                }),
                ...(input.paid_to_instrument_id !== undefined && {
                    paid_to_instrument_id: input.paid_to_instrument_id,
                }),
                ...(input.note !== undefined && { payment_note: input.note }),
            };
            if (share.key === "CODED") {
                const sale = await SaleService.createIn(tx, { ...common, kind: "CODED", items: qrItems });
                for (const id of bottleIds) await SaleScanService.scanIn(tx, sale.id, id, actor_id);
                written.push(sale.id);
            } else {
                const sale = await SaleService.createIn(tx, {
                    ...common,
                    kind: "STOCK",
                    warehouse_id: input.warehouse_id!,
                    items: stockItems,
                });
                written.push(sale.id);
            }
        }
        if (pending)
            await recordAdvanceIn(tx, {
                customer_id: input.customer_id!,
                amount: paid,
                instrument_id: input.paid_to_instrument_id!,
                date: input.sale_date,
                actor_id,
                note: input.note ?? "Advance with a sale priced later",
            });
        return written;
    }, { timeout: 30_000 + bottleIds.length * 3_000 }); // ponytail: ~10 queries a bottle, done one by one
    return resultFor(ids);
}

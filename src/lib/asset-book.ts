import { Prisma } from "../../prisma/generated/prisma/client";
import { DAYS_PER_MONTH, lifeDays, nextCharge } from "./asset-charge";
import { EQUIPMENT_WRITE_OFF } from "./paid-at-create";
import { farmDay } from "./farm-day";

type Tx = Prisma.TransactionClient;
const D = (v: Prisma.Decimal | number | null | undefined) => new Prisma.Decimal(v ?? 0);

/** An asset's running totals: cost charged so far (batches + idle), days used, cost left. */
export async function assetBook(tx: Tx, asset: { id: string; purchase_cost: Prisma.Decimal }) {
    const sum = await tx.assetDepreciation.aggregate({
        where: { asset_id: asset.id },
        _sum: { amount: true, days: true },
    });
    const charged = D(sum._sum.amount);
    const remaining = Prisma.Decimal.max(D(asset.purchase_cost).minus(charged), 0);
    return { charged, used: D(sum._sum.days), remaining };
}

export const DAY = 86_400_000;
/** Farm-day number of an instant (the unit lib/asset-days counts in). */
export const dayNo = (d: Date) => Math.round(farmDay(d).getTime() / DAY);
/** The stored label for a farm-day number (UTC midnight, like farmDay). */
export const dayDate = (n: number) => new Date(n * DAY);

/** How much of each farm day this asset's rows have paid (rows from before day tracking have none). */
export async function paidByDay(tx: Tx, assetId: string): Promise<Map<number, number>> {
    const rows = await tx.assetDepreciation.findMany({ where: { asset_id: assetId }, select: { day_shares: true } });
    const paid = new Map<number, number>();
    for (const r of rows) {
        for (const [day, share] of Object.entries((r.day_shares ?? {}) as Record<string, number>)) {
            paid.set(Number(day), (paid.get(Number(day)) ?? 0) + share);
        }
    }
    return paid;
}

type Chargeable = { id: string; purchase_cost: Prisma.Decimal; useful_life_months: number };

/** What `shares` (day -> part of the day) cost this asset now, from its history (lib/asset-charge). */
export async function costOfDays(tx: Tx, asset: Chargeable, shares: Map<number, number>) {
    const days = [...shares.values()].reduce((a, b) => a + b, 0);
    const book = await assetBook(tx, asset);
    const amount = nextCharge({
        cost: asset.purchase_cost,
        life: lifeDays(asset.useful_life_months),
        charged: book.charged,
        used: book.used,
        share: D(days),
    });
    return { amount, days: Math.round(days * 10_000) / 10_000, day_shares: Object.fromEntries(shares) };
}

/** Post `days` as idle cost (a row with no batch), each only for what's left unpaid of it, and settle idle
 *  through `through`. Writes nothing when it all comes to 0 (paid off, or every day already paid). */
export async function postIdle(tx: Tx, asset: Chargeable, days: number[], paid: Map<number, number>, through: number) {
    const shares = new Map<number, number>();
    for (const d of days) {
        const left = Math.round((1 - (paid.get(d) ?? 0)) * 1e6) / 1e6;
        if (left > 0) shares.set(d, left);
    }
    if (shares.size > 0) {
        const c = await costOfDays(tx, asset, shares);
        if (!c.amount.isZero()) {
            await tx.assetDepreciation.create({
                data: { asset_id: asset.id, amount: c.amount, days: c.days, day_shares: c.day_shares, period_end: dayDate(through) },
            });
            for (const [d, sh] of shares) paid.set(d, (paid.get(d) ?? 0) + sh);
        }
    }
    await tx.asset.update({ where: { id: asset.id }, data: { idle_through: dayDate(through) } });
}

/**
 * Dispose an asset for good. Whatever cost hadn't reached a batch yet becomes a farm-level
 * "Equipment write-off" (batchless SHARED_CAPITAL expense) -- Finance counts it as a cost and
 * profit-split counts it as "not in batches". Already DISPOSED = nothing to do, so it can't write off
 * twice. Runs inside the caller's transaction.
 */
export async function writeOffAsset(tx: Tx, assetId: string, actorId: string) {
    // Lock the row so two disposes at once can't both see it ACTIVE (a no-op if the caller holds it).
    await tx.$queryRaw`SELECT id FROM "Asset" WHERE id = ${assetId} FOR UPDATE`;
    const asset = await tx.asset.findUnique({ where: { id: assetId } });
    if (!asset || asset.status === "DISPOSED") return;
    const { remaining } = await assetBook(tx, asset);
    if (remaining.gt(0)) {
        await tx.expense.create({
            data: {
                category: EQUIPMENT_WRITE_OFF,
                cost_type: "SHARED_CAPITAL",
                amount: remaining.toDecimalPlaces(2),
                date: new Date(),
                remarks: `${asset.name} disposed before it was paid off (asset ${asset.id.slice(0, 8)})`,
                recorded_by_id: actorId,
            },
        });
    }
    await tx.asset.update({ where: { id: assetId }, data: { status: "DISPOSED" } });
}

/** The figures the web shows, from rows already loaded (no query per asset). Money at 2 dp. */
export function bookFigures(asset: {
    purchase_cost: Prisma.Decimal;
    useful_life_months: number;
    depreciations: { amount: Prisma.Decimal; days: Prisma.Decimal; batch_id: string | null }[];
}) {
    const charged = asset.depreciations.reduce((t, d) => t.plus(d.amount), D(0));
    const used = asset.depreciations.reduce((t, d) => t.plus(d.days), D(0));
    const idle = asset.depreciations.filter((d) => d.batch_id === null).reduce((t, d) => t.plus(d.amount), D(0));
    const remaining = Prisma.Decimal.max(D(asset.purchase_cost).minus(charged), 0);
    return {
        charged: charged.toFixed(2),
        remaining: remaining.toFixed(2),
        idle: idle.toFixed(2),
        // Months of life used so far (batch days + idle days), one decimal, rounded up so the web and the
        // server agree on "its life must be more than this".
        used_months: used.dividedBy(DAYS_PER_MONTH).toDecimalPlaces(1, Prisma.Decimal.ROUND_UP).toString(),
        paid_off: remaining.isZero(),
        // What a month of use costs from now on (the rate for the life left).
        per_month: nextCharge({
            cost: D(asset.purchase_cost),
            life: lifeDays(asset.useful_life_months),
            charged,
            used,
            share: D(DAYS_PER_MONTH),
        }).toFixed(2),
    };
}

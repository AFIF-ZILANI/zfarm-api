/**
 * Day counting for equipment cost, on farm-day numbers (whole days, lib/farm-day). Pure: the caller loads
 * batches, house arrivals and the QR unit's moves; these only count.
 *
 * Who occupies a house on a day = the latest batch that moved in on or before that day and hadn't ended
 * (the same rule as batchInHouseOn), so a brooder handover goes to the batch that moved in.
 * ponytail: day-by-day loops over a batch's life (~60 days) or an idle window. Fine at farm scale.
 */

/** When a batch ran: start and end farm days, end null = still running. */
export type Span = { start: number; end: number | null };
/** A batch moving into a house: the farm day it counts from, `at` breaks ties (the later arrival wins). */
export type Arrival = { batch: string; house: string; day: number; at: number };
/** The equipment's QR unit sitting somewhere from a farm day on (house null = the warehouse). Sorted by day. */
export type Move = { day: number; house: string | null };

const runs = (s: Span, day: number) => s.start <= day && (s.end === null || s.end >= day);

function houseOn(moves: Move[], day: number): string | null {
    let here: string | null = null;
    for (const m of moves) {
        if (m.day > day) break;
        here = m.house;
    }
    return here;
}

function occupantOn(house: string, day: number, arrivals: Arrival[], spans: Map<string, Span>): string | null {
    let best: Arrival | null = null;
    for (const a of arrivals) {
        if (a.house !== house || a.day > day) continue;
        const s = spans.get(a.batch);
        if (!s || !runs(s, day)) continue;
        if (!best || a.at > best.at) best = a;
    }
    return best?.batch ?? null;
}

function runningOn(day: number, spans: Map<string, Span>): string[] {
    return [...spans].filter(([, s]) => runs(s, day)).map(([id]) => id);
}

type Common = { from: number; to: number; farmWide: boolean; moves: Move[]; arrivals: Arrival[]; spans: Map<string, Span> };

/** Empty days just before a batch arrives get the house ready for it, so it pays for them -- up to this
 *  many. Older empty days (a long closure, say after an outbreak) are idle cost, on no batch. */
export const GAP_TO_NEXT_BATCH = 30;

/** Is the equipment in use on day d? Its house's occupant (house equipment) or the batches running
 *  (farm-wide); empty = nobody, null = in the warehouse (house equipment only). */
function usersOn(i: Common, d: number): string[] | null {
    if (i.farmWide) return runningOn(d, i.spans);
    const house = houseOn(i.moves, d);
    if (house === null) return null;
    const who = occupantOn(house, d, i.arrivals, i.spans);
    return who ? [who] : [];
}

/** Who an empty day d belongs to: the batch(es) that arrive within GAP_TO_NEXT_BATCH days, as long as the
 *  equipment stays put meanwhile. "none" = nobody will (idle), "pending" = can't tell yet (the look-ahead
 *  runs past today). Only for days with nobody using it. */
function claimOf(i: Common, d: number, today: number): string[] | "none" | "pending" {
    const house = i.farmWide ? null : houseOn(i.moves, d);
    for (let e = d + 1; e <= d + GAP_TO_NEXT_BATCH; e++) {
        if (e > today) return "pending";
        if (!i.farmWide && houseOn(i.moves, e) !== house) return "none"; // taken out: the gap ended unused
        const users = usersOn(i, e);
        if (users && users.length > 0) return users;
    }
    return "none";
}

/** How much of each day `batch` owes over [from, to]: house equipment 1 for each day it held the equipment's
 *  house, farm-wide 1/n for each day it ran (n = batches running that day), plus the empty days just before
 *  it arrived (GAP_TO_NEXT_BATCH) -- so pass `from` back that far. `paid` = what earlier rows already paid of
 *  each day: a day is never paid past 1 in total, whatever order batches close in or whatever changed since
 *  (a backdated batch, a whole-farm switch, a same-day handover). `before` = first day not charged (an
 *  asset retired that day). */
export function batchShares(i: Common & { batch: string; paid?: Map<number, number>; before?: number }): Map<number, number> {
    const out = new Map<number, number>();
    const to = i.before === undefined ? i.to : Math.min(i.to, i.before - 1);
    for (let d = i.from; d <= to; d++) {
        let users = usersOn(i, d);
        if (users && users.length === 0) {
            const claim = claimOf(i, d, Number.POSITIVE_INFINITY);
            users = Array.isArray(claim) ? claim : null;
        }
        const want = users?.includes(i.batch) ? 1 / users.length : 0;
        const share = Math.round(Math.min(want, 1 - (i.paid?.get(d) ?? 0)) * 1e6) / 1e6;
        if (share > 0) out.set(d, share);
    }
    return out;
}

/** Idle days in [from, to]: in the warehouse, or empty with no batch arriving within GAP_TO_NEXT_BATCH.
 *  An empty day whose look-ahead runs past `today` can't be judged yet: `settledThrough` stops the day
 *  before the first such day, so the next close looks at it again. */
export function idleDays(i: Common & { today: number }): { days: number[]; settledThrough: number } {
    const days: number[] = [];
    for (let d = i.from; d <= i.to; d++) {
        const users = usersOn(i, d);
        if (users === null) {
            days.push(d);
            continue;
        }
        if (users.length > 0) continue;
        const claim = claimOf(i, d, i.today);
        if (claim === "pending") return { days, settledThrough: d - 1 };
        if (claim === "none") days.push(d);
    }
    return { days, settledThrough: i.to };
}

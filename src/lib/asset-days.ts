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

/** How much of each day `batch` owes over [from, to]: house equipment 1 for each day it held the equipment's
 *  house, farm-wide 1/n for each day it ran (n = batches running that day). `paid` = what earlier rows already
 *  paid of each day: a day is never paid past 1 in total, whatever order batches close in or whatever changed
 *  since (a backdated batch, a whole-farm switch, a same-day handover). `before` = first day not charged
 *  (an asset retired that day). */
export function batchShares(i: Common & { batch: string; paid?: Map<number, number>; before?: number }): Map<number, number> {
    const out = new Map<number, number>();
    const to = i.before === undefined ? i.to : Math.min(i.to, i.before - 1);
    for (let d = i.from; d <= to; d++) {
        let want = 0;
        if (i.farmWide) {
            const running = runningOn(d, i.spans);
            if (running.includes(i.batch)) want = 1 / running.length;
        } else {
            const house = houseOn(i.moves, d);
            if (house !== null && occupantOn(house, d, i.arrivals, i.spans) === i.batch) want = 1;
        }
        const share = Math.round(Math.min(want, 1 - (i.paid?.get(d) ?? 0)) * 1e6) / 1e6;
        if (share > 0) out.set(d, share);
    }
    return out;
}

/** Days in [from, to] no batch used the equipment: house equipment in the warehouse or in an empty house;
 *  farm-wide with no batch running. */
export function unoccupiedDays(i: Common): number[] {
    const out: number[] = [];
    for (let d = i.from; d <= i.to; d++) {
        if (i.farmWide) {
            if (runningOn(d, i.spans).length === 0) out.push(d);
        } else {
            const house = houseOn(i.moves, d);
            if (house === null || occupantOn(house, d, i.arrivals, i.spans) === null) out.push(d);
        }
    }
    return out;
}

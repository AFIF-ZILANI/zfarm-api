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

/** Day-equivalents `batch` owes over [from, to]: house equipment 1 per day it held the equipment's house,
 *  farm-wide 1/n per day it ran, n = batches running that day. */
export function batchDays(i: Common & { batch: string }): number {
    let days = 0;
    for (let d = i.from; d <= i.to; d++) {
        if (i.farmWide) {
            const running = runningOn(d, i.spans);
            if (running.includes(i.batch)) days += 1 / running.length;
        } else {
            const house = houseOn(i.moves, d);
            if (house !== null && occupantOn(house, d, i.arrivals, i.spans) === i.batch) days += 1;
        }
    }
    return Math.round(days * 10_000) / 10_000;
}

/** Days in [from, to] no batch used the equipment: house equipment in the warehouse or in an empty house;
 *  farm-wide with no batch running. */
export function idleDays(i: Common): number {
    let days = 0;
    for (let d = i.from; d <= i.to; d++) {
        if (i.farmWide) {
            if (runningOn(d, i.spans).length === 0) days += 1;
        } else {
            const house = houseOn(i.moves, d);
            if (house === null || occupantOn(house, d, i.arrivals, i.spans) === null) days += 1;
        }
    }
    return days;
}

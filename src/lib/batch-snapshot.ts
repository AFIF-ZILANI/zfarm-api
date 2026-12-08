import { cycleDay, farmDay } from "@lib/farm-day";

/**
 * The one place the farm's FCR, cost per kg and average weight are worked out. Every page reads it.
 *
 * The farm weighs weekly: weighed on day 8 = after the feed of days 1-7. Each weighing is a snapshot of the
 * batch at that moment, the morning of the weighing day:
 *
 *   average weight  bird-weighted across the houses weighed that day: Σ(house avg × its birds) ÷ Σ birds
 *   live weight     birds alive that morning × that average, plus kg already sold
 *   weight gain     live weight − the chicks' weight at placement (all placed × the Day-1 average)
 *   FCR             feed eaten before that day ÷ weight gain       (the gain basis Sonali results are reported
 *                                                                   on; dead birds not added back)
 *   cost per kg     cost before that day ÷ live weight              (what a kg sold cost to raise)
 *
 * Feed and cost after the weighing wait for the next one, so the figure doesn't drift between weighings.
 * Once every bird has gone the batch's final figures: all feed ÷ (all kg sold − placement weight), and all
 * cost ÷ all kg sold.
 */
export type SnapshotInput = {
    starting_date: Date;
    /** Last day bird-days count: actual_end_date, or now for a running batch. */
    end_date: Date;
    placed: number;
    /** Birds on hand now. */
    live: number;
    /** baseline: how a transfer's birds are counted per house (see houseSnapshots); null = not chosen. */
    moves: { date: Date; from: string | null; to: string | null; qty: number; reason: string; baseline?: TransferBaseline | null }[];
    deaths: { date: Date; house_id: string; count: number }[];
    sales: { date: Date; birds: number; kg: number; houses: { house_id: string; birds: number }[] }[];
    /** kg null = a feed item with no kg conversion: the total can't be known, so neither can FCR. */
    feed: { date: Date; kg: number | null; house_id?: string }[];
    /** The batch's own costs, dated: chicks, stock used, direct expenses, depreciation. */
    costs: { date: Date; amount: number }[];
    /** The batch's share of each month's farm-wide costs ("2026-11"), split by bird-days. */
    shared: { month: string; amount: number }[];
    weighings: { date: Date; house_id: string; grams: number }[];
};

export type Snapshot = {
    /** The weighing day; null = the final figures, every bird gone. */
    day: number | null;
    avg_weight_g: number | null;
    /** Birds alive that morning (0 for the final figures). */
    birds: number;
    weight_kg: number;
    /** Live weight less the chicks' placement weight; null without a Day-1 weighing to take it from. */
    gain_kg: number | null;
    feed_kg: number | null;
    fcr: number | null;
    cost: number;
    cost_per_kg: number | null;
};

/** One house's figures at its own weighing, on the same formula as the batch's: feed ÷ (live weight − the weight
 *  it started from). A house starts from its chicks on Day 1, or restarts at a weighing after a move (since_day). */
export type HouseSnapshot = {
    house_id: string;
    day: number;
    avg_weight_g: number;
    birds: number;
    weight_kg: number;
    /** null on the weighing the house restarts from (since_day = day): that weighing is its new starting weight. */
    gain_kg: number | null;
    feed_kg: number | null;
    fcr: number | null;
    /** The day this house's gain, feed and FCR count from. */
    since_day: number;
    /** Birds moved in from another house since this house's previous weighing: its average weight changed
     *  partly by mixing, not growth, so the gain between those two weighings can't be read off it. */
    moved_in: number;
};

export type TransferBaseline = "LAST_WEIGHING" | "NEXT_WEIGHING";
/** A weighing this many days old or newer can stand in for the moved birds' weight. */
export const RECENT_WEIGHING_DAYS = 2;

const r = (n: number, dp: number) => Number(n.toFixed(dp));

/**
 * Per-house figures. A transfer moves birds whose weight nobody took that day, so it's counted one of two ways,
 * picked when the move is recorded:
 *
 *   LAST_WEIGHING  the source house was weighed in the last 2 days: the birds left at that average weight. It
 *                  leaves the source like a sale and arrives in the new house as starting weight; both houses
 *                  keep counting. (The day or two of growth since that weighing lands in the new house.)
 *   NEXT_WEIGHING  both houses drop the days until their next weighing and restart their count from it.
 *
 * Not chosen (older moves, the app): LAST_WEIGHING when there is a recent weighing, else NEXT_WEIGHING.
 */
function houseSnapshots(b: SnapshotInput, chickKg: number | null): HouseSnapshot[] {
    const day = (d: Date) => cycleDay(b.starting_date, d);
    type Ledger = { birds: number; feed: number; feedKnown: boolean; start: number | null; sold: number; since: number; restart: boolean };
    const ledgers = new Map<string, Ledger>();
    const of = (h: string) => {
        let l = ledgers.get(h);
        if (!l) ledgers.set(h, (l = { birds: 0, feed: 0, feedKnown: true, start: 0, sold: 0, since: 1, restart: false }));
        return l;
    };
    /** The house's latest weighing on or before day t, if recent enough to stand in for moved birds. */
    const recentWeighing = (house: string, t: number) =>
        b.weighings
            .filter((w) => w.house_id === house && day(w.date) <= t && t - day(w.date) <= RECENT_WEIGHING_DAYS)
            .sort((x, y) => x.date.getTime() - y.date.getTime())
            .at(-1);

    // Everything that changes a house's birds, in the order it happened. All of a day's events count from
    // the next morning, like the batch's bird counts.
    type Event = { at: Date; run: () => void };
    const events: Event[] = [];
    for (const m of b.moves) {
        events.push({
            at: m.date,
            run: () => {
                if (m.from && m.to) {
                    const from = of(m.from);
                    const to = of(m.to);
                    const t = day(m.date);
                    const w = recentWeighing(m.from, t);
                    if (w && (m.baseline ?? "LAST_WEIGHING") === "LAST_WEIGHING") {
                        // A house refilled after standing empty starts over with these birds.
                        if (to.birds <= 0) Object.assign(to, { feed: 0, feedKnown: true, start: 0, sold: 0, since: t, restart: false });
                        const kg = (m.qty * w.grams) / 1000;
                        from.sold += kg;
                        if (to.start !== null) to.start += kg;
                    } else {
                        from.restart = true;
                        to.restart = true;
                    }
                    from.birds -= m.qty;
                    to.birds += m.qty;
                } else if (m.to) {
                    const l = of(m.to);
                    l.birds += m.qty;
                    // Placed chicks bring their placement weight; a one-sided count fix doesn't, as for the batch.
                    if (m.reason === "INITIAL") l.start = chickKg === null || l.start === null ? null : l.start + m.qty * chickKg;
                } else if (m.from) {
                    of(m.from).birds -= m.qty;
                }
            },
        });
    }
    for (const x of b.deaths) events.push({ at: x.date, run: () => void (of(x.house_id).birds -= x.count) });
    for (const s of b.sales) {
        events.push({
            at: s.date,
            run: () => {
                for (const h of s.houses) {
                    of(h.house_id).birds -= h.birds;
                    if (s.birds > 0) of(h.house_id).sold += (s.kg * h.birds) / s.birds;
                }
            },
        });
    }
    events.sort((x, y) => x.at.getTime() - y.at.getTime());

    const weighDays = [...new Set(b.weighings.map((w) => day(w.date)))].sort((x, y) => x - y);
    const lastWeighed = new Map<string, number>();
    const out: HouseSnapshot[] = [];
    let e = 0;
    for (let d = 1; d <= (weighDays.at(-1) ?? 0); d++) {
        // The morning of day d: snapshot the houses weighed today before today's feed and events land.
        for (const w of b.weighings.filter((x) => day(x.date) === d)) {
            const l = of(w.house_id);
            if (l.birds <= 0) continue; // no birds on record here that morning (old data): nothing to weigh against
            const since = lastWeighed.get(w.house_id) ?? 0;
            const moved_in = b.moves
                .filter((m) => m.from && m.to === w.house_id && day(m.date) >= since && day(m.date) < d)
                .reduce((s, m) => s + m.qty, 0);
            lastWeighed.set(w.house_id, d);
            const weight = (l.birds * w.grams) / 1000 + l.sold;
            // Restarting: this weighing is the house's new starting weight, the days before it are dropped.
            if (l.restart) Object.assign(l, { feed: 0, feedKnown: true, start: weight, since: d, restart: false });
            const gain = l.start === null || l.since === d ? null : weight - l.start;
            const feed = l.feedKnown && l.since !== d ? l.feed : null;
            out.push({
                house_id: w.house_id,
                day: d,
                avg_weight_g: r(w.grams, 1),
                birds: l.birds,
                weight_kg: r(weight, 3),
                gain_kg: gain === null ? null : r(gain, 3),
                feed_kg: feed === null ? null : r(feed, 3),
                fcr: feed && gain !== null && gain > 0 ? r(feed / gain, 3) : null,
                since_day: l.since,
                moved_in,
            });
        }
        for (const f of b.feed) {
            if (!f.house_id || day(f.date) !== d) continue;
            const l = of(f.house_id);
            if (f.kg === null) l.feedKnown = false;
            else l.feed += f.kg;
        }
        while (e < events.length && day(events[e]!.at) <= d) events[e++]!.run();
    }
    return out;
}

export function batchSnapshots(b: SnapshotInput): { weighings: Snapshot[]; current: Snapshot | null; houses: HouseSnapshot[] } {
    const day = (d: Date) => cycleDay(b.starting_date, d);
    // Bird-days (for shared costs) run to the batch's end; the day arrays also reach any later-dated entry.
    const last = day(b.end_date);
    const span = Math.max(
        last,
        ...[...b.moves, ...b.deaths, ...b.sales, ...b.weighings].map((x) => day(x.date)),
    );

    // Change in birds per day, felt from the next morning (a death on day 8 still counts at day 8's weighing).
    const total = new Array<number>(span + 2).fill(0);
    const house = new Map<string, number[]>();
    const bump = (h: string | null, d: Date, by: number) => {
        if (!h) return;
        const row = house.get(h) ?? new Array<number>(span + 2).fill(0);
        row[day(d)]! += by;
        house.set(h, row);
    };
    for (const m of b.moves) {
        bump(m.from, m.date, -m.qty);
        bump(m.to, m.date, m.qty);
        // Only a one-sided ADJUSTMENT changes the flock (a force-close takes the rest off); INITIAL is `placed`.
        if (m.reason === "ADJUSTMENT" && !m.from !== !m.to) total[day(m.date)]! += m.to ? m.qty : -m.qty;
    }
    for (const x of b.deaths) {
        bump(x.house_id, x.date, -x.count);
        total[day(x.date)]! -= x.count;
    }
    for (const s of b.sales) {
        for (const h of s.houses) bump(h.house_id, s.date, -h.birds);
        total[day(s.date)]! -= s.birds;
    }
    // Birds the morning of day d: everything before it.
    const alive = [0, b.placed];
    for (let d = 2; d <= span + 1; d++) alive[d] = alive[d - 1]! + total[d - 1]!;
    const birdsIn = (h: string, d: number) => (house.get(h) ?? []).slice(1, d).reduce((s, v) => s + v, 0);

    // Shared costs land across their month by bird-days, so a weighing on the 10th carries a third of it.
    const startDay = farmDay(b.starting_date).getTime();
    const monthOf = (d: number) => new Date(startDay + (d - 1) * 86_400_000).toISOString().slice(0, 7);
    const birdDays = (month: string, before: number) => {
        let sum = 0;
        for (let d = 1; d < before && d <= last; d++) if (monthOf(d) === month) sum += Math.max(alive[d]!, 0);
        return sum;
    };
    const sharedBefore = (d: number) =>
        b.shared.reduce((s, m) => {
            const all = birdDays(m.month, last + 1);
            return s + (all > 0 ? (m.amount * birdDays(m.month, d)) / all : monthOf(d) > m.month ? m.amount : 0);
        }, 0);

    const feedBefore = (d: number) => {
        let kg = 0;
        for (const f of b.feed) {
            if (day(f.date) >= d) continue;
            if (f.kg === null) return null;
            kg += f.kg;
        }
        return kg;
    };
    // The placement weighing written at batch creation: Day 1, before any feed.
    const placement = b.weighings.filter((w) => day(w.date) === 1);
    const startKg = placement.length
        ? (b.placed * placement.reduce((s, w) => s + w.grams, 0)) / placement.length / 1000
        : null;
    const snap = (at: number | null, avg: number | null, birds: number, weight: number, feed: number | null, cost: number): Snapshot => ({
        day: at,
        avg_weight_g: avg === null ? null : r(avg, 1),
        birds,
        weight_kg: r(weight, 3),
        gain_kg: startKg === null ? null : r(weight - startKg, 3),
        feed_kg: feed === null ? null : r(feed, 3),
        fcr: feed && startKg !== null && weight - startKg > 0 ? r(feed / (weight - startKg), 3) : null,
        cost: r(cost, 2),
        cost_per_kg: cost > 0 && weight > 0 ? r(cost / weight, 2) : null,
    });

    const days = [...new Set(b.weighings.map((w) => day(w.date)))].sort((x, y) => x - y);
    const weighings = days.map((d) => {
        const samples = b.weighings.filter((w) => day(w.date) === d);
        const counts = samples.map((w) => Math.max(birdsIn(w.house_id, d), 0));
        const counted = counts.reduce((s, n) => s + n, 0);
        // A house with no recorded birds that morning (placement day, old data) can't weigh in: plain mean then.
        const avg =
            counted > 0
                ? samples.reduce((s, w, i) => s + w.grams * counts[i]!, 0) / counted
                : samples.reduce((s, w) => s + w.grams, 0) / samples.length;
        const sold = b.sales.filter((s) => day(s.date) < d);
        const birds = Math.max(alive[d]!, 0);
        const weight = (birds * avg) / 1000 + sold.reduce((s, x) => s + x.kg, 0);
        const cost = b.costs.filter((c) => day(c.date) < d).reduce((s, c) => s + c.amount, 0) + sharedBefore(d);
        return snap(d, avg, birds, weight, feedBefore(d), cost);
    });

    let current: Snapshot | null = weighings.filter((w) => w.day! > 1).at(-1) ?? null;
    if (b.live === 0 && b.sales.length > 0) {
        const kg = b.sales.reduce((s, x) => s + x.kg, 0);
        const sold = b.sales.reduce((s, x) => s + x.birds, 0);
        const cost = b.costs.reduce((s, c) => s + c.amount, 0) + b.shared.reduce((s, m) => s + m.amount, 0);
        current = snap(null, sold > 0 ? (kg * 1000) / sold : null, 0, kg, feedBefore(Infinity), cost);
    }
    return { weighings, current, houses: houseSnapshots(b, startKg === null || b.placed <= 0 ? null : startKg / b.placed) };
}

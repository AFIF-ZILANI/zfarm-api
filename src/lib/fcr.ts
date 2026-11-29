import { cycleDay } from "@lib/farm-day";

export type FcrInput = {
    starting_date: Date;
    placed: number;
    /** kg null = a feed item with no kg conversion: the total can't be known, so neither can FCR. */
    feed: { date: Date; kg: number | null }[];
    deaths: { date: Date; count: number }[];
    sales: { date: Date; birds: number; kg: number }[];
    /** Every sample of the batch; `birds` is the house's bird count, to weigh houses against each other. */
    weighings: { date: Date; grams: number; birds: number }[];
    /** Birds on hand now. */
    live: number;
};

export type Fcr = {
    /** The weighing day the figure is taken at; null once every bird has gone (the batch's final FCR). */
    day: number | null;
    feed_kg: number | null;
    /** Live weight then: birds on hand x their sample weight, plus kg already sold. */
    weight_kg: number | null;
    fcr: number | null;
};

/**
 * FCR the industry's way (Aviagen's objectives): feed ÷ live weight, the chicks' placement weight included
 * and dead birds not added back. Feed and weight have to cover the same days, so for a flock still on the
 * farm it's taken at its latest weighing: weighed on day 8 = feed of days 1-7 against the birds alive that
 * morning at that weight, plus what was sold before. Feed eaten since then waits for the next weighing.
 * Once every bird is gone it's the final figure: all feed ÷ all kg sold.
 */
export function fcrSnapshot(b: FcrInput): Fcr {
    const day = (d: Date) => cycleDay(b.starting_date, d);
    const feedBefore = (limit: number) => {
        let kg = 0;
        for (const f of b.feed) {
            if (day(f.date) >= limit) continue;
            if (f.kg === null) return null;
            kg += f.kg;
        }
        return kg;
    };
    const result = (at: number | null, feed_kg: number | null, weight_kg: number | null): Fcr => ({
        day: at,
        feed_kg: feed_kg === null ? null : Number(feed_kg.toFixed(3)),
        weight_kg: weight_kg === null ? null : Number(weight_kg.toFixed(3)),
        fcr: feed_kg && weight_kg && weight_kg > 0 ? Number((feed_kg / weight_kg).toFixed(3)) : null,
    });

    if (b.live === 0 && b.sales.length > 0)
        return result(null, feedBefore(Infinity), b.sales.reduce((s, x) => s + x.kg, 0));

    // Day 1 is the placement weighing: no feed before it, so it's the start, not a snapshot.
    const at = Math.max(0, ...b.weighings.map((w) => day(w.date)));
    if (at <= 1) return result(null, null, null);
    const samples = b.weighings.filter((w) => day(w.date) === at);
    const birdsWeighed = samples.reduce((s, w) => s + w.birds, 0);
    // ponytail: houses weighted by their birds today; a house emptied since its sample counts as 0.
    const grams =
        birdsWeighed > 0
            ? samples.reduce((s, w) => s + w.grams * w.birds, 0) / birdsWeighed
            : samples.reduce((s, w) => s + w.grams, 0) / samples.length;
    const before = <T extends { date: Date }>(xs: T[]) => xs.filter((x) => day(x.date) < at);
    const sold = before(b.sales);
    const alive =
        b.placed - before(b.deaths).reduce((s, d) => s + d.count, 0) - sold.reduce((s, x) => s + x.birds, 0);
    const weight = (Math.max(alive, 0) * grams) / 1000 + sold.reduce((s, x) => s + x.kg, 0);
    return result(at, feedBefore(at), weight);
}

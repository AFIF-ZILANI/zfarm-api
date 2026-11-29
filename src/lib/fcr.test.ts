import { test, expect } from "bun:test";
import { fcrSnapshot, type FcrInput } from "./fcr";

const start = new Date("2026-11-01T00:00:00Z");
const day = (n: number) => new Date(start.getTime() + (n - 1) * 86_400_000);
const base: FcrInput = {
    starting_date: start,
    placed: 1000,
    feed: [],
    deaths: [],
    sales: [],
    weighings: [{ date: day(1), grams: 40, birds: 0 }],
    live: 1000,
};
// 20 kg a day for 12 days; 10 died on day 3, 5 more on day 9
const feed = Array.from({ length: 12 }, (_, i) => ({ date: day(i + 1), kg: 20 }));
const deaths = [{ date: day(3), count: 10 }, { date: day(9), count: 5 }];

test("weighed day 8: feed of days 1-7 against the birds alive that morning", () => {
    const r = fcrSnapshot({ ...base, feed, deaths, live: 985, weighings: [...base.weighings, { date: day(8), grams: 200, birds: 985 }] });
    expect(r.day).toBe(8);
    expect(r.feed_kg).toBe(140); // days 1-7, not the 240 kg eaten through day 12
    expect(r.weight_kg).toBe(198); // 990 alive on day 8 x 200 g: day 9's deaths came after
    expect(r.fcr).toBeCloseTo(140 / 198, 3);
});

test("only the placement weighing: no FCR yet", () => {
    expect(fcrSnapshot({ ...base, feed }).fcr).toBeNull();
});

test("feed with no kg conversion before the weighing hides FCR, after it doesn't matter", () => {
    const w = [...base.weighings, { date: day(8), grams: 200, birds: 1000 }];
    expect(fcrSnapshot({ ...base, feed: [...feed, { date: day(5), kg: null }], weighings: w }).fcr).toBeNull();
    expect(fcrSnapshot({ ...base, feed: [...feed, { date: day(10), kg: null }], weighings: w }).fcr).not.toBeNull();
});

test("houses weighed the same day count by their birds; sales before the weighing add their kg", () => {
    const r = fcrSnapshot({
        ...base,
        feed,
        live: 600,
        sales: [{ date: day(6), birds: 400, kg: 60 }],
        weighings: [...base.weighings, { date: day(8), grams: 300, birds: 450 }, { date: day(8), grams: 100, birds: 150 }],
    });
    expect(r.weight_kg).toBe(600 * 0.25 + 60); // 250 g weighted average
});

test("every bird gone: final FCR = all feed / all kg sold", () => {
    const r = fcrSnapshot({
        ...base,
        feed,
        live: 0,
        sales: [{ date: day(11), birds: 500, kg: 400 }, { date: day(12), birds: 500, kg: 420 }],
        weighings: [...base.weighings, { date: day(8), grams: 200, birds: 1000 }],
    });
    expect(r).toEqual({ day: null, feed_kg: 240, weight_kg: 820, fcr: Number((240 / 820).toFixed(3)) });
});

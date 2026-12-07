import { test, expect } from "bun:test";
import { batchSnapshots, type SnapshotInput } from "./batch-snapshot";

const start = new Date("2026-11-01T00:00:00Z");
const day = (n: number) => new Date(start.getTime() + (n - 1) * 86_400_000);
const A = "house-a";
const B = "house-b";
const base: SnapshotInput = {
    starting_date: start,
    end_date: day(20),
    placed: 1000,
    live: 1000,
    moves: [{ date: day(1), from: null, to: A, qty: 1000, reason: "INITIAL" }],
    deaths: [],
    sales: [],
    feed: Array.from({ length: 20 }, (_, i) => ({ date: day(i + 1), kg: 20 })), // 20 kg a day
    costs: [],
    shared: [],
    weighings: [{ date: day(1), house_id: A, grams: 40 }],
};

test("weighed day 8: feed and cost of days 1-7 against the birds alive that morning", () => {
    const { weighings, current } = batchSnapshots({
        ...base,
        live: 985,
        deaths: [{ date: day(3), house_id: A, count: 10 }, { date: day(8), house_id: A, count: 5 }],
        costs: [{ date: day(1), amount: 50_000 }, { date: day(5), amount: 4_400 }, { date: day(12), amount: 9_999 }],
        weighings: [...base.weighings, { date: day(8), house_id: A, grams: 200 }],
    });
    expect(weighings.map((w) => w.day)).toEqual([1, 8]);
    expect(weighings[0]!.fcr).toBeNull(); // placement: nothing eaten yet
    expect(current).toEqual({
        day: 8,
        avg_weight_g: 200,
        birds: 990, // day 8's deaths came after the morning weighing
        weight_kg: 198,
        gain_kg: 158, // less the 1000 chicks x 40 g placed
        feed_kg: 140, // days 1-7, not the 400 kg eaten through day 20
        fcr: Number((140 / 158).toFixed(3)), // on the gain
        // cost per kg stays on live weight: what a kg sold cost to raise
        cost: 54_400, // the day-12 cost waits for the next weighing
        cost_per_kg: Number((54_400 / 198).toFixed(2)),
    });
});

test("flock split into two houses: each house's weight counts by its birds", () => {
    const { current } = batchSnapshots({
        ...base,
        moves: [...base.moves, { date: day(10), from: A, to: B, qty: 400, reason: "TRANSFER" }],
        weighings: [
            ...base.weighings,
            { date: day(15), house_id: A, grams: 500 }, // 600 birds
            { date: day(15), house_id: B, grams: 400 }, // 400 birds
        ],
    });
    // (600 x 500 + 400 x 400) / 1000 birds = 460 g
    expect(current!.avg_weight_g).toBe(460);
    expect(current!.weight_kg).toBe(460);
});

test("shared costs land by bird-days: a weighing mid-month carries only the days before it", () => {
    const { current } = batchSnapshots({
        ...base,
        end_date: day(30),
        shared: [{ month: "2026-11", amount: 3_000 }], // 30 equal bird-days in November
        weighings: [...base.weighings, { date: day(11), house_id: A, grams: 300 }],
    });
    expect(current!.cost).toBe(1_000); // days 1-10 of 30
});

test("a one-sided ADJUSTMENT changes the flock; a transfer doesn't", () => {
    const { current } = batchSnapshots({
        ...base,
        moves: [
            ...base.moves,
            { date: day(4), from: A, to: null, qty: 100, reason: "ADJUSTMENT" },
            { date: day(5), from: A, to: B, qty: 300, reason: "TRANSFER" },
        ],
        weighings: [...base.weighings, { date: day(8), house_id: A, grams: 200 }],
    });
    expect(current!.birds).toBe(900);
    expect(current!.weight_kg).toBe(180); // house A's sample stands for B's birds too
});

test("feed with no kg conversion before the weighing hides FCR, not cost per kg", () => {
    const { current } = batchSnapshots({
        ...base,
        feed: [...base.feed, { date: day(5), kg: null }],
        costs: [{ date: day(1), amount: 1_000 }],
        weighings: [...base.weighings, { date: day(8), house_id: A, grams: 200 }],
    });
    expect(current!.fcr).toBeNull();
    expect(current!.cost_per_kg).toBe(5);
});

test("sales before the weighing add their kg; every bird gone gives the final figures", () => {
    const sale = (d: number, birds: number, kg: number) => ({ date: day(d), birds, kg, houses: [{ house_id: A, birds }] });
    const partly = batchSnapshots({
        ...base,
        live: 600,
        sales: [sale(6, 400, 60)],
        weighings: [...base.weighings, { date: day(8), house_id: A, grams: 250 }],
    });
    expect(partly.current!.weight_kg).toBe(600 * 0.25 + 60);

    const done = batchSnapshots({
        ...base,
        live: 0,
        costs: [{ date: day(1), amount: 8_200 }],
        shared: [{ month: "2026-11", amount: 1_000 }],
        sales: [sale(19, 500, 400), sale(20, 500, 420)],
        weighings: [...base.weighings, { date: day(15), house_id: A, grams: 700 }],
    });
    expect(done.current).toEqual({
        day: null,
        avg_weight_g: 820,
        birds: 0,
        weight_kg: 820,
        gain_kg: 780,
        feed_kg: 400,
        fcr: Number((400 / 780).toFixed(3)),
        cost: 9_200,
        cost_per_kg: Number((9_200 / 820).toFixed(2)),
    });
});

test("no Day-1 weighing: no placement weight to take off, so no FCR; cost per kg still shows", () => {
    const { current } = batchSnapshots({
        ...base,
        costs: [{ date: day(1), amount: 1_000 }],
        weighings: [{ date: day(8), house_id: A, grams: 200 }],
    });
    expect(current!.fcr).toBeNull();
    expect(current!.cost_per_kg).toBe(5);
});

// ── per house ──

const feedIn = (house: string, from: number, to: number, kg: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => ({ date: day(from + i), kg, house_id: house }));

test("houses: moved birds take their share of feed and placement weight, and the houses add up to the batch", () => {
    const { houses, current } = batchSnapshots({
        ...base,
        moves: [...base.moves, { date: day(10), from: A, to: B, qty: 400, reason: "TRANSFER" }],
        // A eats 20 kg a day through the move day, then the houses eat 12 and 8.
        feed: [...feedIn(A, 1, 10, 20), ...feedIn(A, 11, 20, 12), ...feedIn(B, 11, 20, 8)],
        weighings: [
            ...base.weighings,
            { date: day(15), house_id: A, grams: 500 },
            { date: day(15), house_id: B, grams: 400 },
        ],
    });
    const a = houses.find((h) => h.house_id === A && h.day === 15)!;
    const b = houses.find((h) => h.house_id === B && h.day === 15)!;
    // A: 200 kg by the move, 40% leaves with the birds; then 4 days x 12 kg. 600 x 500 g, less 600 x 40 g.
    expect(a).toMatchObject({ birds: 600, feed_kg: 168, weight_kg: 300, gain_kg: 276, fcr: Number((168 / 276).toFixed(3)), moved_in: 0 });
    // B: 80 kg came with its birds, then 4 days x 8 kg. 400 x 400 g, less 400 x 40 g.
    expect(b).toMatchObject({ birds: 400, feed_kg: 112, weight_kg: 160, gain_kg: 144, fcr: Number((112 / 144).toFixed(3)), moved_in: 400 });
    expect(a.feed_kg! + b.feed_kg!).toBe(current!.feed_kg!);
    expect(a.gain_kg! + b.gain_kg!).toBe(current!.gain_kg!);
});

test("houses: birds moved the day before weighing don't make the new house's FCR jump", () => {
    const { houses, current } = batchSnapshots({
        ...base,
        moves: [...base.moves, { date: day(14), from: A, to: B, qty: 500, reason: "TRANSFER" }],
        feed: feedIn(A, 1, 20, 20), // B hasn't been fed on its own yet
        weighings: [
            ...base.weighings,
            { date: day(15), house_id: A, grams: 300 },
            { date: day(15), house_id: B, grams: 300 },
        ],
    });
    const b = houses.find((h) => h.house_id === B && h.day === 15)!;
    // Half of A's 280 kg came with the birds: B's FCR is the same as A's and the batch's, not 0 or 50.
    expect(b.feed_kg).toBe(140);
    expect(b.fcr).toBe(current!.fcr);
    expect(houses.find((h) => h.house_id === A && h.day === 15)!.fcr).toBe(current!.fcr);
});

test("houses: moved_in counts birds moved in since that house's previous weighing only", () => {
    const { houses } = batchSnapshots({
        ...base,
        moves: [
            ...base.moves,
            { date: day(5), from: A, to: B, qty: 300, reason: "TRANSFER" },
            { date: day(10), from: A, to: B, qty: 100, reason: "TRANSFER" },
        ],
        weighings: [
            ...base.weighings,
            { date: day(8), house_id: B, grams: 150 },
            { date: day(12), house_id: B, grams: 250 },
            { date: day(15), house_id: B, grams: 400 },
        ],
    });
    expect(houses.filter((h) => h.house_id === B).map((h) => [h.day, h.moved_in])).toEqual([
        [8, 300],
        [12, 100], // the day-10 move: this gain is held on the web
        [15, 0],
    ]);
});

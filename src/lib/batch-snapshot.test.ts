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

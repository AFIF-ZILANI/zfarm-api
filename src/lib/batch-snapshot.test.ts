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

test("houses: a move right after a weighing carries that weight; both houses keep counting and add up to the batch", () => {
    const input: SnapshotInput = {
        ...base,
        moves: [...base.moves, { date: day(10), from: A, to: B, qty: 400, reason: "TRANSFER", baseline: "LAST_WEIGHING" }],
        // A eats 20 kg a day through the move day, then the houses eat 12 and 8.
        feed: [...feedIn(A, 1, 10, 20), ...feedIn(A, 11, 20, 12), ...feedIn(B, 11, 20, 8)],
        weighings: [
            ...base.weighings,
            { date: day(9), house_id: A, grams: 250 }, // the day before the move
            { date: day(15), house_id: A, grams: 500 },
            { date: day(15), house_id: B, grams: 400 },
        ],
    };
    const { houses, current } = batchSnapshots(input);
    const a = houses.find((h) => h.house_id === A && h.day === 15)!;
    const b = houses.find((h) => h.house_id === B && h.day === 15)!;
    // A: all its feed; the 400 birds left at 250 g = 100 kg, counted like a sale. 600 x 500 g + 100 kg − 40 kg chicks.
    expect(a).toMatchObject({ birds: 600, feed_kg: 248, weight_kg: 400, gain_kg: 360, since_day: 1, moved_in: 0 });
    // B: only its own feed, gain on top of the 100 kg the birds arrived at. Counting from the move.
    expect(b).toMatchObject({ birds: 400, feed_kg: 32, weight_kg: 160, gain_kg: 60, fcr: Number((32 / 60).toFixed(3)), since_day: 10, moved_in: 400 });
    expect(a.feed_kg! + b.feed_kg!).toBe(current!.feed_kg!);
    expect(a.gain_kg! + b.gain_kg!).toBe(current!.gain_kg!);

    // Picked "next weighing" instead: both houses drop the days and restart at day 15.
    const next = batchSnapshots({ ...input, moves: [...base.moves, { ...input.moves[1]!, baseline: "NEXT_WEIGHING" }] }).houses;
    expect(next.filter((h) => h.day === 15).map((h) => [h.since_day, h.fcr])).toEqual([[15, null], [15, null]]);
});

test("houses: moved days after the last weighing: both houses restart at their next weighing", () => {
    const { houses } = batchSnapshots({
        ...base,
        // Asked for the last weighing, but it's Day 1, four days old: too old to stand in, so it restarts.
        moves: [...base.moves, { date: day(5), from: A, to: B, qty: 500, reason: "TRANSFER", baseline: "LAST_WEIGHING" }],
        feed: [...feedIn(A, 1, 5, 20), ...feedIn(A, 6, 20, 10), ...feedIn(B, 6, 20, 10)],
        weighings: [
            ...base.weighings,
            { date: day(8), house_id: A, grams: 200 },
            { date: day(8), house_id: B, grams: 180 },
            { date: day(15), house_id: A, grams: 500 },
            { date: day(15), house_id: B, grams: 450 },
        ],
    });
    // Day 8 is each house's new starting weight: nothing to show yet, B's 1-2 bags don't become an FCR.
    expect(houses.filter((h) => h.day === 8).map((h) => [h.since_day, h.gain_kg, h.feed_kg, h.fcr])).toEqual([
        [8, null, null, null],
        [8, null, null, null],
    ]);
    // Day 15: days 8-14 only. A 500 x (500 − 200) g = 150 kg on 70 kg; B 500 x (450 − 180) g = 135 kg on 70 kg.
    const at15 = (h: string) => houses.find((x) => x.house_id === h && x.day === 15)!;
    expect(at15(A)).toMatchObject({ gain_kg: 150, feed_kg: 70, fcr: Number((70 / 150).toFixed(3)), since_day: 8 });
    expect(at15(B)).toMatchObject({ gain_kg: 135, feed_kg: 70, fcr: Number((70 / 135).toFixed(3)), since_day: 8 });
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

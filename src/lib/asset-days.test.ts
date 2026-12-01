import { describe, test, expect } from "bun:test";
import { batchShares, idleDays as idle, GAP_TO_NEXT_BATCH, type Arrival, type Span, type Move } from "./asset-days";

const sum = (m: Map<number, number>) => Math.round([...m.values()].reduce((a, b) => a + b, 0) * 10_000) / 10_000;
const batchDays = (i: Parameters<typeof batchShares>[0]) => sum(batchShares(i));
// Far enough in the future that every gap is settled.
const LATER = 1000;
const idleDays = (i: Omit<Parameters<typeof idle>[0], "today">) => idle({ ...i, today: LATER }).days.length;

// Days are farm-day numbers (1, 2, 3...). Spans: when each batch ran. Arrivals: which batch moved into
// which house on which day. Moves: where the equipment's QR unit sat from which day.
const spans = new Map<string, Span>([
    ["A", { start: 1, end: 30 }],
    ["B", { start: 20, end: 60 }],
    ["C", { start: 70, end: null }], // still running
]);
// A in the brooder days 1-14, then the grow-out house; B takes the brooder from day 20.
const arrivals: Arrival[] = [
    { batch: "A", house: "brooder", day: 1, at: 1 },
    { batch: "A", house: "grow", day: 15, at: 2 },
    { batch: "B", house: "brooder", day: 20, at: 3 },
];
const inBrooder: Move[] = [{ day: 1, house: "brooder" }];

describe("batchDays: house equipment", () => {
    test("a batch pays the days it occupied the equipment's house", () => {
        // A holds the brooder days 1-19 (nobody took it over until B on day 20).
        expect(batchDays({ batch: "A", from: 1, to: 30, farmWide: false, moves: inBrooder, arrivals, spans })).toBe(19);
    });

    test("the batch that moves in takes the house over", () => {
        // B: days 20-60 in the brooder.
        expect(batchDays({ batch: "B", from: 20, to: 60, farmWide: false, moves: inBrooder, arrivals, spans })).toBe(41);
    });

    test("days the equipment was in the warehouse aren't charged", () => {
        const moves: Move[] = [
            { day: 1, house: "brooder" },
            { day: 5, house: null },
            { day: 10, house: "brooder" },
        ];
        // brooder days 1-4 and 10-19 for A
        expect(batchDays({ batch: "A", from: 1, to: 30, farmWide: false, moves, arrivals, spans })).toBe(14);
    });

    test("before its first move the equipment is in no house", () => {
        expect(batchDays({ batch: "A", from: 1, to: 30, farmWide: false, moves: [{ day: 10, house: "brooder" }], arrivals, spans })).toBe(10);
    });
});

describe("batchDays: farm-wide", () => {
    test("each day is split across the batches running that day", () => {
        // A runs 1-30; B overlaps 20-30 (11 days at 1/2), so A pays 19 + 5.5
        expect(batchDays({ batch: "A", from: 1, to: 30, farmWide: true, moves: [], arrivals, spans })).toBe(24.5);
    });

    test("a window that starts later (bought mid-batch) counts from there", () => {
        expect(batchDays({ batch: "A", from: 25, to: 30, farmWide: true, moves: [], arrivals, spans })).toBe(3);
    });
});

describe("idleDays", () => {
    test("house equipment: an empty house no batch comes back to is idle once the gap is settled", () => {
        // brooder: A 1-19, B 20-60, nobody after (C lives elsewhere)
        expect(idleDays({ from: 1, to: 80, farmWide: false, moves: inBrooder, arrivals, spans })).toBe(20);
    });

    test("an empty spell still open (under 30 days old) waits: the next batch may claim it", () => {
        const r = idle({ from: 1, to: 80, farmWide: false, moves: inBrooder, arrivals, spans, today: 80 });
        expect(r.days).toEqual([]);
        expect(r.settledThrough).toBe(60); // day 61 onward is still pending
    });

    test("farm-wide: days no batch ran go to the batch that starts next, so none are idle", () => {
        // A 1-30, B 20-60, C starts 70: the gap 61-69 is C's
        expect(idleDays({ from: 1, to: 80, farmWide: true, moves: [], arrivals, spans })).toBe(0);
    });

    test("an empty window has no idle days", () => {
        expect(idleDays({ from: 10, to: 9, farmWide: true, moves: [], arrivals, spans })).toBe(0);
    });

    test("days in the warehouse are idle straight away", () => {
        const moves: Move[] = [{ day: 1, house: null }];
        const r = idle({ from: 1, to: 5, farmWide: false, moves, arrivals, spans, today: 5 });
        expect(r.days).toEqual([1, 2, 3, 4, 5]);
        expect(r.settledThrough).toBe(5);
    });
});

describe("the empty days before a batch arrives are that batch's (up to 30)", () => {
    // House H: X runs 1-10, then it stands empty until Y moves in.
    const gapSpans = (yStart: number) =>
        new Map<string, Span>([
            ["X", { start: 1, end: 10 }],
            ["Y", { start: yStart, end: yStart + 19 }],
        ]);
    const gapArrivals = (yStart: number): Arrival[] => [
        { batch: "X", house: "H", day: 1, at: 1 },
        { batch: "Y", house: "H", day: yStart, at: 2 },
    ];
    const inH: Move[] = [{ day: 1, house: "H" }];

    test("a 10-day cleaning gap goes to the batch that moves in", () => {
        const s = gapSpans(21);
        const a = gapArrivals(21);
        expect(batchDays({ batch: "Y", from: 21 - GAP_TO_NEXT_BATCH, to: 40, farmWide: false, moves: inH, arrivals: a, spans: s })).toBe(30); // 10 + 20
        expect(idleDays({ from: 1, to: 40, farmWide: false, moves: inH, arrivals: a, spans: s })).toBe(0);
    });

    test("a long closure: the last 30 days go to the next batch, older days are idle", () => {
        const s = gapSpans(61); // empty 11-60
        const a = gapArrivals(61);
        expect(batchDays({ batch: "Y", from: 61 - GAP_TO_NEXT_BATCH, to: 80, farmWide: false, moves: inH, arrivals: a, spans: s })).toBe(50); // 31-60 + 61-80
        expect(idleDays({ from: 1, to: 80, farmWide: false, moves: inH, arrivals: a, spans: s })).toBe(20); // 11-30
    });

    test("the previous batch doesn't pay for the gap", () => {
        const s = gapSpans(21);
        const a = gapArrivals(21);
        expect(batchDays({ batch: "X", from: 1, to: 10, farmWide: false, moves: inH, arrivals: a, spans: s })).toBe(10);
    });

    test("equipment taken out during the gap: its empty days before that are idle, not the next batch's", () => {
        const s = gapSpans(21);
        const a = gapArrivals(21);
        const moves: Move[] = [{ day: 1, house: "H" }, { day: 15, house: null }, { day: 21, house: "H" }];
        expect(idleDays({ from: 1, to: 40, farmWide: false, moves, arrivals: a, spans: s })).toBe(10); // 11-14 + 15-20
        expect(batchDays({ batch: "Y", from: 1, to: 40, farmWide: false, moves, arrivals: a, spans: s })).toBe(20);
    });

    test("a day already paid isn't paid again (same-day turnover, a day posted idle earlier)", () => {
        const paid = new Map([[19, 1], [20, 1]]);
        // B would own the brooder 20-60; day 20 was already paid by someone else
        const m = batchShares({ batch: "B", from: 20, to: 22, farmWide: false, moves: inBrooder, arrivals, spans, paid });
        expect([...m.entries()]).toEqual([[21, 1], [22, 1]]);
    });

    test("a farm-wide share is capped at what's left of the day", () => {
        const paid = new Map([[25, 0.8]]);
        const m = batchShares({ batch: "A", from: 25, to: 25, farmWide: true, moves: [], arrivals, spans, paid });
        expect(m.get(25)).toBeCloseTo(0.2, 6); // 1/2 wanted, 0.2 left
    });

    test("days before a cut-off (retired) aren't charged", () => {
        const m = batchShares({ batch: "A", from: 1, to: 30, farmWide: false, moves: inBrooder, arrivals, spans, before: 11 });
        expect(sum(m)).toBe(10);
    });
});

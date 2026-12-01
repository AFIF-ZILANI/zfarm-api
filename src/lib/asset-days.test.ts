import { describe, test, expect } from "bun:test";
import { batchDays, idleDays, type Arrival, type Span, type Move } from "./asset-days";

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
    test("house equipment: days its house had no batch, or it sat in the warehouse", () => {
        // brooder: A 1-19, B 20-60, nobody 61-80 (C lives elsewhere)
        expect(idleDays({ from: 1, to: 80, farmWide: false, moves: inBrooder, arrivals, spans })).toBe(20);
    });

    test("farm-wide: days no batch was running", () => {
        // A 1-30, B 20-60, C 70-: nobody on 61-69
        expect(idleDays({ from: 1, to: 80, farmWide: true, moves: [], arrivals, spans })).toBe(9);
    });

    test("an empty window has no idle days", () => {
        expect(idleDays({ from: 10, to: 9, farmWide: true, moves: [], arrivals, spans })).toBe(0);
    });
});

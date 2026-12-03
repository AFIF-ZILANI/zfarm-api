import { describe, test, expect } from "bun:test";
import { Prisma } from "../../prisma/generated/prisma/client";
import { splitBill, type BillPart } from "./counter-split";

const D = (n: number | string) => new Prisma.Decimal(n);
const two = (a: number, b: number): BillPart[] => [
    { key: "CODED", subtotal: D(a) },
    { key: "STOCK", subtotal: D(b) },
];

describe("splitBill", () => {
    test("one part, no discount: the net is the subtotal and paid is what was paid", () => {
        const [only] = splitBill([{ key: "CODED", subtotal: D(100) }], undefined, D(50));
        expect(only!.discount).toBeUndefined();
        expect(only!.net.toString()).toBe("100");
        expect(only!.paid.toString()).toBe("50");
    });

    test("a flat discount splits by subtotal, the cent remainder on the last part", () => {
        const [a, b] = splitBill(two(100, 200), { type: "FLAT", value: 10 }, D(0));
        expect(a!.discount).toEqual({ type: "FLAT", value: 3.33 });
        expect(b!.discount).toEqual({ type: "FLAT", value: 6.67 });
        expect(a!.net.toString()).toBe("96.67");
        expect(b!.net.toString()).toBe("193.33");
    });

    test("a percent discount is the same percent on every part", () => {
        const [a, b] = splitBill(two(100, 200), { type: "PERCENT", value: 10 }, D(0));
        expect(a!.discount).toEqual({ type: "PERCENT", value: 10 });
        expect(b!.discount).toEqual({ type: "PERCENT", value: 10 });
        expect(a!.net.toString()).toBe("90");
        expect(b!.net.toString()).toBe("180");
    });

    test("a single part keeps the whole flat discount", () => {
        const [only] = splitBill([{ key: "STOCK", subtotal: D(300) }], { type: "FLAT", value: 25 }, D(0));
        expect(only!.discount).toEqual({ type: "FLAT", value: 25 });
        expect(only!.net.toString()).toBe("275");
    });

    test("payment fills the parts in the order given, each at most its net", () => {
        const [a, b] = splitBill(two(600, 400), undefined, D(700));
        expect(a!.paid.toString()).toBe("600");
        expect(b!.paid.toString()).toBe("100");
    });

    test("paying more than the whole bill is refused", () => {
        expect(() => splitBill(two(600, 400), undefined, D(1001))).toThrow(
            "paid_amount cannot exceed the sale total",
        );
        // The discount comes off first: 900 net, so 901 is too much.
        expect(() => splitBill(two(600, 400), { type: "FLAT", value: 100 }, D(901))).toThrow(
            "paid_amount cannot exceed the sale total",
        );
    });

    test("a flat discount bigger than the bill, or a percent over 100, is refused", () => {
        expect(() => splitBill(two(600, 400), { type: "FLAT", value: 1001 }, D(0))).toThrow(
            "cannot exceed",
        );
        expect(() => splitBill(two(600, 400), { type: "PERCENT", value: 101 }, D(0))).toThrow(
            "cannot exceed 100",
        );
    });
});

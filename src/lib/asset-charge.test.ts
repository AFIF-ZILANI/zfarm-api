import { describe, test, expect } from "bun:test";
import { Prisma } from "../../prisma/generated/prisma/client";
import { nextCharge } from "./asset-charge";

const D = (v: number | string) => new Prisma.Decimal(v);
const base = { cost: D(10000), life: 20, charged: D(0), used: D(0), share: D(1) };

describe("nextCharge", () => {
    test("a fresh asset charges cost / life", () => {
        expect(nextCharge(base).toString()).toBe("500");
    });

    test("a farm-wide half share charges half", () => {
        expect(nextCharge({ ...base, share: D(0.5) }).toString()).toBe("250");
    });

    test("a paid-off asset charges nothing", () => {
        expect(nextCharge({ ...base, charged: D(10000), used: D(20) }).toString()).toBe("0");
    });

    test("an uneven split lands exactly on the cost", () => {
        let charged = D(0);
        const got: string[] = [];
        for (let used = 0; used < 3; used++) {
            const c = nextCharge({ ...base, life: 3, charged, used: D(used) });
            got.push(c.toFixed(2));
            charged = charged.plus(c);
        }
        expect(got).toEqual(["3333.33", "3333.34", "3333.33"]);
        expect(charged.toFixed(2)).toBe("10000.00");
    });

    test("a longer life re-spreads only what is left", () => {
        const c = nextCharge({ cost: D(18000), life: 25, charged: D(10000), used: D(10), share: D(1) });
        expect(c.toFixed(2)).toBe("533.33");
    });

    test("the last fraction of life sweeps the remainder", () => {
        expect(nextCharge({ ...base, charged: D(9750), used: D(19.5) }).toString()).toBe("250");
    });

    test("used past the life (farm-wide rounding) charges what is left", () => {
        expect(nextCharge({ ...base, charged: D(9990), used: D(20.5) }).toString()).toBe("10");
    });

    test("a farm-wide share in its last fraction of life sweeps the remainder", () => {
        expect(nextCharge({ ...base, charged: D(9750), used: D(19.5), share: D(0.5) }).toString()).toBe("250");
    });

    test("farm-wide thirds pay off exactly, in about life / share charges", () => {
        let charged = D(0);
        let used = D(0);
        let n = 0;
        while (charged.lt(10000) && n < 100) {
            const share = D(0.3333);
            charged = charged.plus(nextCharge({ ...base, charged, used, share }));
            used = used.plus(share);
            n++;
        }
        expect(charged.toFixed(2)).toBe("10000.00");
        expect(n).toBeLessThanOrEqual(61);
    });
});

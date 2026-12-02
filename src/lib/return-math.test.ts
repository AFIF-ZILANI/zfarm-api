import { describe, test, expect } from "bun:test";
import { Prisma } from "../../prisma/generated/prisma/client";
import { lineCredit } from "./return-math";

const D = (v: number) => new Prisma.Decimal(v);

describe("lineCredit", () => {
    test("the line's net unit price, scaled by the sale's own discount", () => {
        // Line 5 x 100 = 500 on a sale of 500 + 500 with 100 off (total 900): 2 back credits 2 x 100 x 0.9.
        const credit = lineCredit({
            lineTotal: D(500),
            lineQty: D(5),
            qty: D(2),
            saleTotal: D(900),
            linesSum: D(1000),
        });
        expect(credit.toFixed(2)).toBe("180.00");
    });
    test("a sale whose lines sum to nothing credits nothing", () => {
        expect(
            lineCredit({
                lineTotal: D(0),
                lineQty: D(1),
                qty: D(1),
                saleTotal: D(0),
                linesSum: D(0),
            }).toFixed(2),
        ).toBe("0.00");
    });
});

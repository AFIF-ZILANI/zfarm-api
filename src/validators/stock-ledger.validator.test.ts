import { test, expect } from "bun:test";
import { StockReason } from "../../prisma/generated/prisma/client";
import { listStockLedgerQuerySchema } from "./stock-ledger.validator";

test("every stock reason can be filtered on", () => {
    for (const reason of Object.values(StockReason))
        expect(listStockLedgerQuerySchema.safeParse({ reason }).success).toBe(true);
    expect(listStockLedgerQuerySchema.safeParse({ reason: "NOPE" }).success).toBe(false);
});

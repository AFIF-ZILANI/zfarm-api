import { test, expect } from "bun:test";
import prisma from "@lib/db";

// Prod's DB is ~200 ms a round trip: a counter sale of 3 bottles ran past Prisma's 5 s default and was
// thrown away as a 503 (2026-12-10). Transactions get a longer budget by default.
test("a transaction may run past 5 s", async () => {
    const out = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 AS ok FROM pg_sleep(5.5)`;
        return "saved";
    });
    expect(out).toBe("saved");
}, 15_000);

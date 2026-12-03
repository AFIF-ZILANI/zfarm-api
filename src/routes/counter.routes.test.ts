import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { Hono } from "hono";
import prisma from "@lib/db";
import { AppError } from "@lib/app-error";
import { sendError } from "@lib/response";
import { authorize } from "@middlewares/authorize";
import { sharedInstrumentId, sharedWarehouseId, seedStock } from "@lib/test-fixtures";
import { cleanCustomers } from "@lib/customer-test-fixtures";
import { counterRoutes } from "./counter.routes";

// The routes in-process behind a fixture identity and the real permission middleware.
let profileId: string;
let employeeRole = "MANAGER";
const app = new Hono();
app.use("*", async (c, next) => {
    c.set(
        "auth" as never,
        {
            profile_id: profileId,
            role: "EMPLOYEE",
            employee_role: employeeRole,
            employee_id: "emp-test",
        } as never,
    );
    await next();
});
app.use("*", authorize);
app.onError((e, c) =>
    e instanceof AppError ? sendError(c, e) : c.json({ message: e.message }, 500),
);
app.route("/counter", counterRoutes);
const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, {
        method,
        ...(body !== undefined && {
            body: JSON.stringify(body),
            headers: { "Content-Type": "application/json" },
        }),
    });
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text || "{}") };
};

describe("/counter", () => {
    let wh: string;
    let instrument: string;
    let feed: string;

    beforeAll(async () => {
        wh = await sharedWarehouseId();
        instrument = await sharedInstrumentId();
        profileId = (
            await prisma.profiles.create({
                data: {
                    name: "Counter Routes",
                    mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                    role: "ADMIN",
                },
            })
        ).id;
        feed = (
            await prisma.item.create({
                data: {
                    name: `Route Feed ${crypto.randomUUID()}`,
                    normalized_key: `route feed ${crypto.randomUUID()}`,
                    category: "OTHER",
                    unit: "BAG",
                },
            })
        ).id;
        await seedStock(feed, wh, 100);
    });

    afterAll(async () => {
        const sales = (
            await prisma.sale.findMany({ where: { recorded_by_id: profileId }, select: { id: true } })
        ).map((s) => s.id);
        await prisma.payment.deleteMany({ where: { ref_id: { in: sales } } });
        await prisma.saleItem.deleteMany({ where: { sale_id: { in: sales } } });
        await prisma.sale.deleteMany({ where: { id: { in: sales } } });
        await prisma.stockLedger.deleteMany({ where: { item_id: feed } });
        await prisma.item.delete({ where: { id: feed } });
        await cleanCustomers({ customers: [], accounts: [], profiles: [profileId] });
    });

    test("a worker is refused", async () => {
        employeeRole = "WORKER";
        try {
            expect((await call("GET", "/counter/accounts")).status).toBe(403);
            expect((await call("GET", "/counter/customers")).status).toBe(403);
        } finally {
            employeeRole = "MANAGER";
        }
    });

    test("reads: customers, accounts (only id, label, type), an unknown code is a 404", async () => {
        const customers = await call("GET", "/counter/customers?search=zzzz-nobody");
        expect(customers.status).toBe(200);
        expect(customers.body.data).toEqual([]);
        const accounts = await call("GET", "/counter/accounts");
        expect(accounts.status).toBe(200);
        for (const a of accounts.body.data) expect(Object.keys(a).sort()).toEqual(["id", "label", "type"]);
        expect((await call("GET", `/counter/units/${crypto.randomUUID()}`)).status).toBe(404);
    });

    test("stock items need a warehouse; with one they are listed", async () => {
        expect((await call("GET", "/counter/stock-items")).status).toBe(400);
        const ok = await call("GET", `/counter/stock-items?warehouse_id=${wh}`);
        expect(ok.status).toBe(200);
        expect(ok.body.data.map((i: { item_id: string }) => i.item_id)).toContain(feed);
    });

    test("a new customer can be made from the phone", async () => {
        const mobile = `+880${Math.floor(1e9 + Math.random() * 8e9)}`;
        const made = await call("POST", "/counter/customers", { name: "Route Customer", mobile });
        expect(made.status).toBe(201);
        expect(made.body.data).toMatchObject({ name: "Route Customer", mobile, owed: "0.00" });
        const row = await prisma.customers.findUniqueOrThrow({ where: { id: made.body.data.id } });
        await cleanCustomers({ customers: [row.id], accounts: [], profiles: [] });
    });

    test("Save: no lines is a 400; a stock sale saves, shows in my recent sales and detail, and carries no farm cost", async () => {
        const none = await call("POST", "/counter/sales", {
            client_key: crypto.randomUUID(),
            sale_date: "2026-12-03",
            paid_amount: 0,
        });
        expect(none.status).toBe(400);

        const saved = await call("POST", "/counter/sales", {
            client_key: crypto.randomUUID(),
            sale_date: "2026-12-03",
            warehouse_id: wh,
            stock_lines: [{ item_id: feed, unit: "BAG", quantity: 2, unit_price: 25 }],
            paid_amount: 50,
            paid_to_instrument_id: instrument,
        });
        expect(saved.status).toBe(201);
        expect(saved.body.data).toMatchObject({ total: "50.00", paid: "50.00", due: "0.00" });
        const id = saved.body.data.sales[0].id;

        const list = await call("GET", "/counter/sales");
        expect(list.status).toBe(200);
        expect(list.body.data.map((r: { id: string }) => r.id)).toContain(id);
        const detail = await call("GET", `/counter/sales/${id}`);
        expect(detail.status).toBe(200);
        expect(detail.body.data.lines[0]).toMatchObject({ unit_price: "25.00", total_price: "50.00" });
        for (const r of [saved, list, detail]) expect(r.text).not.toContain("cost_total");
    });
});

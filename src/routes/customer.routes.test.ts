import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { Hono } from "hono";
import { AppError } from "@lib/app-error";
import { canAccess } from "@lib/permissions";
import { sendError } from "@lib/response";
import {
    cleanCustomers,
    makeAccount,
    makeCustomer,
    makeProfile,
    makeSale,
} from "@lib/customer-test-fixtures";
import { paymentRoutes } from "./payment.routes";
import { customerRoutes } from "./customer.routes";

// The routes in-process behind a fixture identity -- what authenticate would have set.
let profileId: string;
let account: string;
let id: string;
const app = new Hono();
app.use("*", async (c, next) => {
    c.set(
        "auth" as never,
        { profile_id: profileId, role: "ADMIN", employee_role: null, employee_id: null } as never,
    );
    await next();
});
app.onError((e, c) =>
    e instanceof AppError ? sendError(c, e) : c.json({ message: e.message }, 500),
);
app.route("/customers", customerRoutes);
app.route("/payments", paymentRoutes);
const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, {
        method,
        ...(body !== undefined && {
            body: JSON.stringify(body),
            headers: { "Content-Type": "application/json" },
        }),
    });
    return {
        status: res.status,
        body: (await res.json().catch(() => ({ data: {} }))) as {
            data: {
                id: string;
                advance: string;
                recorded_by_id: string;
                closing: string;
                lines: { kind: string }[];
            };
        },
    };
};
beforeAll(async () => {
    profileId = await makeProfile("Customer Routes");
    account = await makeAccount("Customer routes");
    id = await makeCustomer();
});
afterAll(() => cleanCustomers({ customers: [id], accounts: [account], profiles: [profileId] }));

describe("/customers money", () => {
    test("old balance, receive, refund, use advance, dues, balances, remove; the caller is the recorder", async () => {
        expect(
            (
                await call("PATCH", `/customers/${id}/opening`, {
                    opening_due: 100,
                    opening_date: "2011-01-01",
                })
            ).status,
        ).toBe(200);
        const paid = await call("POST", `/customers/${id}/payments`, {
            amount: 300,
            payment_date: "2011-01-05",
            instrument_id: account,
            recorded_by_id: crypto.randomUUID(),
        });
        expect(paid.status).toBe(201);
        expect(paid.body.data.recorded_by_id).toBe(profileId);
        expect(
            (
                await call("POST", `/customers/${id}/refunds`, {
                    amount: 50,
                    payment_date: "2011-01-06",
                    instrument_id: account,
                })
            ).status,
        ).toBe(201);
        expect((await call("GET", `/customers/${id}/dues`)).body.data.advance).toBe("150.00");
        const sale = await makeSale(id, profileId, 100, new Date(Date.UTC(2011, 0, 7)));
        expect(
            (
                await call("POST", `/customers/${id}/use-advance`, {
                    ref_type: "SALE",
                    ref_id: sale,
                    amount: 100,
                })
            ).status,
        ).toBe(200);
        expect((await call("GET", `/customers/${id}/dues`)).body.data.advance).toBe("50.00");
        expect(JSON.stringify((await call("GET", "/customers/balances")).body.data)).toContain(id);
        expect(
            (
                await call("POST", `/customers/${id}/payments/${paid.body.data.id}/remove`, {
                    reason: "wrong",
                })
            ).status,
        ).toBe(409);
        expect(
            (await call("POST", `/customers/${id}/payments/${paid.body.data.id}/remove`, {}))
                .status,
        ).toBe(400);
    });
    test("the statement: lines and a closing balance; a bad date is a 400", async () => {
        const st = (await call("GET", `/customers/${id}/statement?from=2011-01-02`)).body.data;
        expect(st.lines.map((l) => l.kind)).toEqual(["PAYMENT", "ADVANCE_REFUND", "SALE"]);
        expect(st.closing).toBe("-50.00");
        expect((await call("GET", `/customers/${id}/statement?from=nope`)).status).toBe(400);
        expect((await call("GET", `/customers/${crypto.randomUUID()}/statement`)).status).toBe(404);
    });
    test("bad input is a 4xx, never a 500", async () => {
        for (const [m, p, b] of [
            ["POST", `/customers/${id}/payments`, {}],
            [
                "POST",
                `/customers/${id}/payments`,
                { amount: 1e12, payment_date: "2011-01-05", instrument_id: account },
            ],
            [
                "POST",
                `/customers/${id}/payments`,
                { amount: 5, payment_date: "nope", instrument_id: account },
            ],
            ["POST", `/customers/${id}/refunds`, { amount: -1 }],
            ["POST", `/customers/${id}/use-advance`, {}],
            [
                "POST",
                `/customers/${id}/use-advance`,
                { ref_type: "SALE", ref_id: crypto.randomUUID(), amount: 1e6 },
            ],
            ["PATCH", `/customers/${id}/opening`, { opening_due: 1e12, opening_date: "2011-01-01" }],
            ["GET", "/customers/unknown/dues", undefined],
            [
                "POST",
                "/customers/unknown/payments",
                { amount: 5, payment_date: "2011-01-05", instrument_id: account },
            ],
        ] as const) {
            const s = (await call(m, p, b)).status;
            expect([m, p, s >= 400 && s < 500]).toEqual([m, p, true]);
        }
    });
    test("parts of a customer payment can't be authored as plain payments", async () => {
        for (const ref_type of ["CUSTOMER_ADVANCE", "CUSTOMER_OPENING"])
            expect(
                (
                    await call("POST", "/payments", {
                        ref_type,
                        ref_id: id,
                        amount: 5,
                        payment_date: "2011-01-05",
                        to_instrument_id: account,
                    })
                ).status,
            ).toBe(400);
        expect(
            (await call("GET", "/payments/outstanding?ref_type=CUSTOMER_ADVANCE")).status,
        ).toBeLessThan(500);
    });
    test("admins only", () => {
        const who = (employee_role: string) => ({
            profile_id: "p",
            role: "EMPLOYEE" as const,
            employee_role,
            employee_id: "e",
        });
        for (const [m, p] of [
            ["GET", "/customers/balances"],
            ["GET", "/customers/x/dues"],
            ["GET", "/customers/x/statement"],
            ["POST", "/customers/x/payments"],
            ["POST", "/customers/x/refunds"],
            ["POST", "/customers/x/use-advance"],
            ["PATCH", "/customers/x/opening"],
            ["POST", "/customers/x/payments/x/remove"],
        ] as const)
            for (const r of ["WORKER", "MANAGER"])
                expect(canAccess(who(r), m, p, () => undefined)).toBe(false);
    });
});

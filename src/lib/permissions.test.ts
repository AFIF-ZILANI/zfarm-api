import { describe, test, expect } from "bun:test";
import { canAccess } from "./permissions";
import type { AuthContext } from "../types/app";

const none = () => undefined;
const admin: AuthContext = {
    profile_id: "a",
    role: "ADMIN",
    employee_role: null,
    employee_id: null,
};
const worker: AuthContext = {
    profile_id: "w",
    role: "EMPLOYEE",
    employee_role: "WORKER",
    employee_id: "emp-w",
};
const manager: AuthContext = {
    profile_id: "m",
    role: "EMPLOYEE",
    employee_role: "MANAGER",
    employee_id: "emp-m",
};
const other: AuthContext = {
    profile_id: "o",
    role: "EMPLOYEE",
    employee_role: "ACCOUNTANT",
    employee_id: "emp-o",
};

describe("canAccess", () => {
    test("workers and managers may use their own notification inbox", () => {
        for (const who of [worker, manager]) {
            expect(canAccess(who, "GET", "/notifications", none)).toBe(true);
            expect(canAccess(who, "GET", "/notifications/unread-count", none)).toBe(true);
            expect(canAccess(who, "POST", "/notifications/read-all", none)).toBe(true);
            expect(canAccess(who, "POST", "/notifications/abc/read", none)).toBe(true);
        }
        expect(canAccess(other, "GET", "/notifications", none)).toBe(false);
    });

    test("workers and managers can read doctors (treatment form's vet picker), not change them", () => {
        for (const who of [worker, manager]) {
            expect(canAccess(who, "GET", "/doctors", none)).toBe(true);
            expect(canAccess(who, "POST", "/doctors", none)).toBe(false);
        }
    });

    test("a manager can resolve an alert, but not run the scan", () => {
        expect(canAccess(manager, "POST", "/alerts/abc/resolve", none)).toBe(true);
        expect(canAccess(manager, "POST", "/alerts/scan", none)).toBe(false);
    });

    test("managers scan QR bottles out of a sale, but never see sales money", () => {
        expect(canAccess(manager, "GET", "/sale-scans", none)).toBe(true);
        expect(canAccess(manager, "GET", "/sale-scans/abc", none)).toBe(true);
        expect(canAccess(manager, "POST", "/sale-scans/abc/scan", none)).toBe(true);
        expect(canAccess(manager, "GET", "/sales", none)).toBe(false);
        expect(canAccess(manager, "GET", "/sales/abc", none)).toBe(false);
        for (const [m, p] of [
            ["GET", "/sale-scans"],
            ["GET", "/sale-scans/abc"],
            ["POST", "/sale-scans/abc/scan"],
        ] as const) {
            expect(canAccess(worker, m, p, none)).toBe(false);
        }
    });

    test("managers use the counter-sale routes; workers and other roles never do", () => {
        const routes = [
            ["GET", "/counter/units/abc"],
            ["GET", "/counter/stock-items"],
            ["GET", "/counter/customers"],
            ["POST", "/counter/customers"],
            ["GET", "/counter/accounts"],
            ["POST", "/counter/sales"],
            ["GET", "/counter/sales"],
            ["GET", "/counter/sales/abc"],
        ] as const;
        for (const [m, p] of routes) {
            expect(canAccess(manager, m, p, none)).toBe(true);
            expect(canAccess(worker, m, p, none)).toBe(false);
            expect(canAccess(other, m, p, none)).toBe(false);
        }
        // The counter is not a back door to the admin's money screens or to editing anything.
        expect(canAccess(manager, "GET", "/payment-instruments", none)).toBe(false);
        expect(canAccess(manager, "DELETE", "/counter/sales/abc", none)).toBe(false);
        expect(canAccess(manager, "POST", "/counter/customers/abc", none)).toBe(false);
    });

    test("admins reach everything", () => {
        for (const [m, p] of [
            ["GET", "/admins"],
            ["POST", "/payroll-payouts"],
            ["DELETE", "/houses/1"],
        ] as const) {
            expect(canAccess(admin, m, p, none)).toBe(true);
        }
    });

    test("workers and managers can log work and read the farm", () => {
        for (const who of [worker, manager]) {
            expect(canAccess(who, "GET", "/houses", none)).toBe(true);
            expect(canAccess(who, "GET", "/items/stock-by-location", none)).toBe(true);
            expect(canAccess(who, "POST", "/weight-records", none)).toBe(true);
            expect(canAccess(who, "POST", "/medications", none)).toBe(true);
            expect(canAccess(who, "POST", "/task-assignments/abc/complete", none)).toBe(true);
        }
    });

    test("manager-only actions are refused to a worker", () => {
        for (const [m, p] of [
            ["POST", "/task-assignments"],
            ["POST", "/task-assignments/abc/cancel"],
            ["POST", "/performance-score-entries"],
            ["POST", "/batch-house-allocations"],
            ["POST", "/batch-feeding-programs"],
            ["POST", "/inventory-adjustments"],
            ["POST", "/alerts"],
            ["POST", "/alerts/abc/resolve"],
            ["POST", "/stock-units/abc/bind"],
            ["POST", "/stock-units/bulk"],
            ["GET", "/employees"],
            ["GET", "/purchase-items"],
            ["POST", "/purchase-items/abc/complete"],
        ] as const) {
            expect(canAccess(worker, m, p, none)).toBe(false);
            expect(canAccess(manager, m, p, none)).toBe(true);
        }
    });

    test("workers and managers may read a house's stock history", () => {
        for (const who of [worker, manager]) {
            for (const path of [
                "/stock-house-allocations",
                "/stock-house-allocations/summary",
                "/consumptions",
                "/consumptions/summary",
            ]) {
                expect(canAccess(who, "GET", path, none)).toBe(true);
            }
        }
        expect(canAccess(other, "GET", "/stock-house-allocations/summary", none)).toBe(false);
    });

    test("workers and managers may move a coded unit; other employee roles may not", () => {
        for (const who of [worker, manager]) {
            expect(canAccess(who, "POST", "/stock-units/abc/relocate", none)).toBe(true);
        }
        expect(canAccess(other, "POST", "/stock-units/abc/relocate", none)).toBe(false);
        // uncoded stock moves by quantity, same tier
        expect(canAccess(worker, "POST", "/stock-transfers", none)).toBe(true);
        expect(canAccess(other, "POST", "/stock-transfers", none)).toBe(false);
        expect(canAccess(worker, "POST", "/stock-units/abc/use", none)).toBe(true);
        // binding stays manager-only
        expect(canAccess(worker, "POST", "/stock-units/abc/bind", none)).toBe(false);
    });

    test("a worker sees only their own employee record, a manager anyone's", () => {
        expect(canAccess(worker, "GET", "/employees/emp-w", none)).toBe(true);
        expect(canAccess(worker, "GET", "/employees/emp-m", none)).toBe(false);
        expect(canAccess(manager, "GET", "/employees/emp-w", none)).toBe(true);
    });

    test("payroll and performance reads need employee_id = self for a worker", () => {
        const q = (id?: string) => (n: string) => (n === "employee_id" ? id : undefined);
        expect(canAccess(worker, "GET", "/payroll-records", q("emp-w"))).toBe(true);
        expect(canAccess(worker, "GET", "/payroll-records", q("emp-m"))).toBe(false);
        expect(canAccess(worker, "GET", "/payroll-records", q())).toBe(false); // no filter = everyone's
        expect(canAccess(worker, "GET", "/performance-score-entries", q("emp-m"))).toBe(false);
        expect(canAccess(manager, "GET", "/payroll-records", q())).toBe(true);
    });

    test("anything not listed is denied -- money, payroll writes, master data, admin surfaces", () => {
        for (const who of [worker, manager]) {
            for (const [m, p] of [
                ["GET", "/admins"],
                ["GET", "/devices"],
                ["GET", "/payments"],
                ["POST", "/payments"],
                ["POST", "/payroll-payouts"],
                ["POST", "/employees"],
                ["POST", "/employees/x/reset-password"],
                ["DELETE", "/houses/1"],
                ["PATCH", "/weight-records/1"],
                ["POST", "/alerts/scan"],
                ["GET", "/audit-logs"],
                ["GET", "/bonus-events"],
                ["POST", "/bonus-events/x/bonuses"],
                ["GET", "/bonus-events/x/proposal"],
                ["GET", "/ingest/v1/sales"],
            ] as const) {
                expect(canAccess(who, m, p, none)).toBe(false);
            }
        }
    });

    test("an employee role with no place in the matrix gets nothing", () => {
        expect(canAccess(other, "GET", "/houses", none)).toBe(false);
    });

    test("fixing or removing a usage record is a manager action", () => {
        for (const [method, path] of [
            ["PATCH", "/consumptions/abc"],
            ["POST", "/consumptions/abc/remove"],
        ] as const) {
            expect(canAccess(manager, method, path, none)).toBe(true);
            expect(canAccess(worker, method, path, none)).toBe(false);
            expect(canAccess(admin, method, path, none)).toBe(true);
        }
    });

    test("a trailing slash does not change the answer", () => {
        expect(canAccess(worker, "GET", "/houses/", none)).toBe(true);
        expect(canAccess(worker, "GET", "/employees/", none)).toBe(false);
    });
});

import { describe, test, expect, afterAll } from "bun:test";
import prisma from "@lib/db";
import { AlertService } from "./alert.service";
import { AppError } from "@lib/app-error";
import { houseNumber } from "@lib/test-fixtures";
import { farmDay } from "@lib/farm-day";

const createdAlertIds: string[] = [];
const createdItemIds: string[] = [];
const createdBatchIds: string[] = [];
const createdHouseIds: string[] = [];
const createdProfileIds: string[] = [];
const createdEmployeeIds: string[] = [];

describe("AlertService", () => {
    afterAll(async () => {
        await prisma.alerts.deleteMany({
            where: {
                OR: [{ id: { in: createdAlertIds } }, { related_id: { in: createdEmployeeIds } }],
            },
        });
        await prisma.stockLedger.deleteMany({ where: { item_id: { in: createdItemIds } } });
        await prisma.item.deleteMany({ where: { id: { in: createdItemIds } } });
        await prisma.mortalityLog.deleteMany({ where: { batch_id: { in: createdBatchIds } } });
        await prisma.batchHouseBalance.deleteMany({ where: { batch_id: { in: createdBatchIds } } });
        await prisma.batchHouseAllocation.deleteMany({
            where: { batch_id: { in: createdBatchIds } },
        });
        await prisma.weightRecords.deleteMany({ where: { batch_id: { in: createdBatchIds } } }); // the Day-1 start weight
        await prisma.batches.deleteMany({ where: { id: { in: createdBatchIds } } });
        await prisma.houses.deleteMany({ where: { id: { in: createdHouseIds } } });
        await prisma.performanceScoreEntry.deleteMany({
            where: { employee_id: { in: createdEmployeeIds } },
        });
        await prisma.employees.deleteMany({ where: { id: { in: createdEmployeeIds } } });
        await prisma.profiles.deleteMany({ where: { id: { in: createdProfileIds } } });
    });

    test("manual create then resolve", async () => {
        const alert = await AlertService.create({
            title: "Manual system alert",
            type: "SYSTEM",
            level: "INFO",
        });
        createdAlertIds.push(alert.id);
        expect(alert.status).toBe("ACTIVE");

        const resolved = await AlertService.resolve(alert.id);
        expect(resolved.status).toBe("RESOLVED");
        expect(resolved.resolved_at).not.toBeNull();
    });

    test("resolving an already-resolved alert throws a conflict", async () => {
        const alert = await AlertService.create({ title: "Once", type: "SYSTEM", level: "INFO" });
        createdAlertIds.push(alert.id);
        await AlertService.resolve(alert.id);

        await expect(AlertService.resolve(alert.id)).rejects.toMatchObject({ status: 409 });
    });

    test("getById on unknown id throws not-found", async () => {
        await expect(
            AlertService.getById("00000000-0000-0000-0000-000000000000"),
        ).rejects.toBeInstanceOf(AppError);
    });

    test("scan raises a low-stock alert and doesn't duplicate it on a second run", async () => {
        const item = await prisma.item.create({
            data: {
                name: `Scan Feed ${crypto.randomUUID()}`,
                normalized_key: `scan feed ${crypto.randomUUID()}`,
                category: "FEED",
                unit: "BAG",
                reorder_level: 50,
            },
        });
        createdItemIds.push(item.id);
        // opening balance of 10, well below reorder_level 50
        await prisma.stockLedger.create({
            data: {
                item_id: item.id,
                quantity: 10,
                direction: "IN",
                reason: "ADJUSTMENT",
                ref_type: "ADJUSTMENT",
                ref_id: crypto.randomUUID(),
                idempotency_key: crypto.randomUUID(),
            },
        });

        await AlertService.runScan();
        const { alerts: firstPass } = await AlertService.getAll({
            page: 1,
            limit: 50,
            type: "FEED",
            status: "ACTIVE",
        });
        const match = firstPass.find((a) => a.related_id === item.id);
        expect(match).toBeDefined();
        createdAlertIds.push(match!.id);

        await AlertService.runScan();
        const { alerts: secondPass } = await AlertService.getAll({
            page: 1,
            limit: 50,
            type: "FEED",
            status: "ACTIVE",
        });
        const matchesAfterRescan = secondPass.filter((a) => a.related_id === item.id);
        expect(matchesAfterRescan.length).toBe(1); // still just one, not duplicated
    });

    test("a supplement's low stock is a Medicine alert, and a scan re-types an open Feed one", async () => {
        const item = await prisma.item.create({
            data: {
                name: `Scan Supplement ${crypto.randomUUID()}`,
                normalized_key: `scan supplement ${crypto.randomUUID()}`,
                category: "SUPPLEMENT",
                unit: "LITER",
                reorder_level: 5,
            },
        });
        createdItemIds.push(item.id);
        // As the scan raised it before supplements counted as medicine.
        const old = await prisma.alerts.create({
            data: {
                title: `${item.name} is out of stock`,
                type: "FEED",
                level: "CRITICAL",
                description: "Current balance 0, reorder level 5",
                audience: ["ADMIN", "MANAGER"],
                dedupe_key: `LOW_STOCK:${item.id}`,
                related_id: item.id,
                issued_at: new Date(),
                idempotency_key: crypto.randomUUID(),
            },
        });
        createdAlertIds.push(old.id);

        await AlertService.runScan();
        const open = await prisma.alerts.findMany({ where: { related_id: item.id, status: "ACTIVE" } });
        expect(open.map((a) => [a.id, a.type])).toEqual([[old.id, "MEDICINE"]]);
    });

    test("scan reminds about a batch due for sale soon, warns once the date passes, and clears on close", async () => {
        const make = (days: number) =>
            prisma.batches.create({
                data: {
                    batch_code: `SELL-${crypto.randomUUID()}`,
                    breed: "CLASSIC",
                    expected_selling_date: new Date(Date.now() + days * 86400_000),
                    initial_chick_count: 100,
                },
            });
        const soon = await make(3);
        const late = await make(-2);
        const far = await make(30);
        createdBatchIds.push(soon.id, late.id, far.id);

        await AlertService.runScan();
        const find = (id: string) =>
            prisma.alerts.findFirst({ where: { dedupe_key: `SELLING_DATE:${id}`, status: "ACTIVE" } });
        const [a, b, c] = await Promise.all([find(soon.id), find(late.id), find(far.id)]);
        if (a) createdAlertIds.push(a.id);
        if (b) createdAlertIds.push(b.id);
        expect(a?.level).toBe("INFO");
        expect(a?.audience).toEqual(["MANAGER"]);
        expect(b?.level).toBe("WARNING");
        expect(c).toBeNull();

        await prisma.batches.update({ where: { id: late.id }, data: { status: "CLOSED" } });
        await AlertService.runScan();
        expect(await find(late.id)).toBeNull();
    });

    test("scan flags a batch 8+ days since its last weighing, and clears once it is weighed", async () => {
        const house = await prisma.houses.create({
            data: { name: "Weigh Due House", type: "BROODER", number: houseNumber() },
        });
        createdHouseIds.push(house.id);
        const profile = await prisma.profiles.create({
            data: { name: "Weigh Recorder", mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`, role: "ADMIN" },
        });
        createdProfileIds.push(profile.id);
        const make = async (daysSinceWeighed: number) => {
            const batch = await prisma.batches.create({
                data: {
                    batch_code: `WEIGH-${crypto.randomUUID()}`,
                    breed: "CLASSIC",
                    expected_selling_date: new Date(Date.now() + 40 * 86400_000),
                    initial_chick_count: 100,
                },
            });
            createdBatchIds.push(batch.id);
            await prisma.weightRecords.create({
                data: {
                    batch_id: batch.id,
                    house_id: house.id,
                    average_wt_grams: 50,
                    sample_size: 10,
                    date: farmDay(new Date(Date.now() - daysSinceWeighed * 86400_000)),
                    measured_by_id: profile.id,
                    idempotency_key: crypto.randomUUID(),
                },
            });
            return batch;
        };
        const [fresh, due, overdue] = [await make(3), await make(8), await make(11)];

        await AlertService.runScan();
        const find = (id: string) =>
            prisma.alerts.findFirst({ where: { dedupe_key: `WEIGH_DUE:${id}`, status: "ACTIVE" } });
        const [a, b, c] = await Promise.all([find(fresh.id), find(due.id), find(overdue.id)]);
        if (b) createdAlertIds.push(b.id);
        if (c) createdAlertIds.push(c.id);
        expect(a).toBeNull();
        expect(b?.level).toBe("INFO");
        expect(c?.level).toBe("WARNING");
        expect(c?.audience).toEqual(["WORKER", "MANAGER"]);

        // Weighing it today clears the alert on the next scan.
        await prisma.weightRecords.create({
            data: {
                batch_id: overdue.id,
                house_id: house.id,
                average_wt_grams: 400,
                sample_size: 10,
                date: farmDay(new Date()),
                measured_by_id: profile.id,
                idempotency_key: crypto.randomUUID(),
            },
        });
        await AlertService.runScan();
        expect(await find(overdue.id)).toBeNull();
    });

    test("scan raises a critical mortality alert when the 24h rate exceeds 1%", async () => {
        const house = await prisma.houses.create({
            data: { name: "Scan House", type: "BROODER", number: houseNumber() },
        });
        createdHouseIds.push(house.id);
        const profile = await prisma.profiles.create({
            data: {
                name: "Scan Recorder",
                mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                role: "ADMIN",
            },
        });
        createdProfileIds.push(profile.id);
        const batch = await prisma.batches.create({
            data: {
                batch_code: `SCAN-${crypto.randomUUID()}`,
                breed: "CLASSIC",
                expected_selling_date: new Date(Date.now() + 30 * 86400_000),
                initial_chick_count: 100,
            },
        });
        createdBatchIds.push(batch.id);
        await prisma.batchHouseBalance.create({
            data: { batch_id: batch.id, house_id: house.id, quantity: 100 },
        });
        // 5 deaths out of 100 live = 5% > 1% threshold
        await prisma.mortalityLog.create({
            data: {
                batch_id: batch.id,
                house_id: house.id,
                count_died: 5,
                date: new Date(),
                recorded_by_id: profile.id,
                idempotency_key: crypto.randomUUID(),
            },
        });

        await AlertService.runScan();
        const { alerts } = await AlertService.getAll({
            page: 1,
            limit: 50,
            type: "BATCH",
            status: "ACTIVE",
        });
        // Raised per house now, so the person in the shed knows which one to look at.
        // After the evening cut-off the daily-log check also raises an alert about this house, so pick by family.
        const match = alerts.find(
            (a) => a.related_id === house.id && a.dedupe_key?.startsWith("MORTALITY:"),
        );
        expect(match).toBeDefined();
        expect(match!.level).toBe("CRITICAL");
        expect(match!.audience).toEqual(["WORKER", "MANAGER"]);
        createdAlertIds.push(match!.id);

        // A worker sees it; a manager-only alert (low stock) stays out of a worker's list.
        const worker = {
            profile_id: "w",
            role: "EMPLOYEE",
            employee_role: "WORKER",
            employee_id: "e",
        } as const;
        const manager = { ...worker, employee_role: "MANAGER" } as const;
        const workerList = await AlertService.getAll(
            { page: 1, limit: 100, status: "ACTIVE" },
            worker,
        );
        expect(workerList.alerts.some((a) => a.id === match!.id)).toBe(true);
        expect(workerList.alerts.every((a) => a.audience.includes("WORKER"))).toBe(true);
        const managerOnly = await AlertService.create({
            title: "Mgr only",
            type: "SYSTEM",
            level: "INFO",
        });
        createdAlertIds.push(managerOnly.id);
        expect(
            (
                await AlertService.getAll({ page: 1, limit: 100, status: "ACTIVE" }, worker)
            ).alerts.some((a) => a.id === managerOnly.id),
        ).toBe(false);
        expect(
            (
                await AlertService.getAll({ page: 1, limit: 100, status: "ACTIVE" }, manager)
            ).alerts.some((a) => a.id === managerOnly.id),
        ).toBe(true);
        await expect(AlertService.getById(managerOnly.id, worker)).rejects.toBeInstanceOf(AppError);

        // The condition clears (the deaths are gone): the next scan resolves the alert by itself.
        await prisma.mortalityLog.deleteMany({ where: { batch_id: batch.id } });
        await AlertService.runScan();
        const after = await prisma.alerts.findUnique({ where: { id: match!.id } });
        expect(after!.status).toBe("RESOLVED");
    });

    test("scan raises a negative-performance-pattern alert for a bad month", async () => {
        const profile = await prisma.profiles.create({
            data: {
                name: "Scan Employee",
                mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                role: "EMPLOYEE",
            },
        });
        createdProfileIds.push(profile.id);
        const employee = await prisma.employees.create({
            data: { profile_id: profile.id, role: "WORKER", reference_salary: 10000 },
        });
        createdEmployeeIds.push(employee.id);
        const giver = await prisma.profiles.create({
            data: {
                name: "Scan Giver",
                mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                role: "ADMIN",
            },
        });
        createdProfileIds.push(giver.id);

        await prisma.performanceScoreEntry.create({
            data: {
                employee_id: employee.id,
                given_by_id: giver.id,
                criterion: "NEGLIGENT_LOSS",
                points: -5,
                reason: "scan test",
                incident_date: new Date(),
                notice_doc_url: "https://example.com/notice", // -4 or worse needs written notice first
                idempotency_key: crypto.randomUUID(),
            },
        });
        await prisma.performanceScoreEntry.create({
            data: {
                employee_id: employee.id,
                given_by_id: giver.id,
                criterion: "UNEXCUSED_ABSENCE",
                points: -2,
                reason: "scan test",
                incident_date: new Date(),
                idempotency_key: crypto.randomUUID(),
            },
        });

        await AlertService.runScan();
        // Queried directly rather than via AlertService.getAll: the dev database
        // can hold far more than one page of stale ACTIVE EMPLOYEE alerts, and this
        // assertion must hold regardless of how many alerts already exist.
        const match = await prisma.alerts.findFirst({
            where: {
                related_id: employee.id,
                type: "EMPLOYEE",
                status: "ACTIVE",
                level: "WARNING",
            },
        });
        expect(match).toBeDefined();
        createdAlertIds.push(match!.id);
    });

    test("scan warns when a probation has already ended", async () => {
        const profile = await prisma.profiles.create({
            data: {
                name: "Probation Scan",
                mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                role: "EMPLOYEE",
            },
        });
        createdProfileIds.push(profile.id);
        const employee = await prisma.employees.create({
            data: {
                profile_id: profile.id,
                role: "WORKER",
                reference_salary: 10000,
                employment_status: "PROBATION",
                // Yesterday -- past due, so this escalates to WARNING.
                probation_end_date: new Date(Date.now() - 86_400_000),
            },
        });
        createdEmployeeIds.push(employee.id);

        await AlertService.runScan();
        const { alerts } = await AlertService.getAll({
            page: 1,
            limit: 100,
            type: "EMPLOYEE",
            status: "ACTIVE",
        });
        const match = alerts.find(
            (a) => a.related_id === employee.id && a.title.includes("probation ended"),
        );
        expect(match).toBeDefined();
        expect(match!.level).toBe("WARNING");
        createdAlertIds.push(match!.id);
    });

    test("scan leaves a probation that is still far off alone", async () => {
        const profile = await prisma.profiles.create({
            data: {
                name: "Probation Far",
                mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                role: "EMPLOYEE",
            },
        });
        createdProfileIds.push(profile.id);
        const employee = await prisma.employees.create({
            data: {
                profile_id: profile.id,
                role: "WORKER",
                reference_salary: 10000,
                employment_status: "PROBATION",
                probation_end_date: new Date(Date.now() + 60 * 86_400_000),
            },
        });
        createdEmployeeIds.push(employee.id);

        await AlertService.runScan();
        const { alerts } = await AlertService.getAll({
            page: 1,
            limit: 100,
            type: "EMPLOYEE",
            status: "ACTIVE",
        });
        expect(
            alerts.some((a) => a.related_id === employee.id && a.title.includes("probation")),
        ).toBe(false);
    });

    /** An active, probation-overdue employee with a bad month: two separate conditions at once. None of
     * the checks involved depend on the day of the month. */
    async function newTroubledEmployee() {
        const profile = await prisma.profiles.create({
            data: {
                name: "Two Conditions",
                mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                role: "EMPLOYEE",
            },
        });
        createdProfileIds.push(profile.id);
        const employee = await prisma.employees.create({
            data: {
                profile_id: profile.id,
                role: "WORKER",
                reference_salary: 10000,
                employment_status: "PROBATION",
                probation_end_date: new Date(Date.now() - 86_400_000), // yesterday: overdue
            },
        });
        createdEmployeeIds.push(employee.id);
        const giver = await prisma.profiles.create({
            data: {
                name: "Two Giver",
                mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`,
                role: "ADMIN",
            },
        });
        createdProfileIds.push(giver.id);
        await prisma.performanceScoreEntry.create({
            data: {
                employee_id: employee.id,
                given_by_id: giver.id,
                criterion: "NEGLIGENT_LOSS",
                points: -5,
                reason: "two conditions",
                incident_date: new Date(),
                notice_doc_url: "https://example.com/notice",
                idempotency_key: crypto.randomUUID(),
            },
        });
        return employee;
    }

    const activeFor = (employeeId: string) =>
        prisma.alerts.findMany({
            where: { related_id: employeeId, status: "ACTIVE" },
            orderBy: { dedupe_key: "asc" },
        });

    test("two conditions about one employee each get their own alert (neither hides the other)", async () => {
        const employee = await newTroubledEmployee();
        await AlertService.runScan();

        const keys = (await activeFor(employee.id)).map((a) => a.dedupe_key);
        // Under the old (type, related_id) dedupe only whichever the parallel checks raised first existed.
        expect(keys).toContain(`NEG_PERF:${employee.id}`);
        expect(keys).toContain(`PROBATION:${employee.id}`);
    });

    test("overlapping scans raise each condition once", async () => {
        const employee = await newTroubledEmployee();
        await Promise.all([AlertService.runScan(), AlertService.runScan(), AlertService.runScan()]);

        const keys = (await activeFor(employee.id)).map((a) => a.dedupe_key);
        expect(new Set(keys).size).toBe(keys.length); // no condition twice
        expect(keys).toContain(`NEG_PERF:${employee.id}`);
    });

    test("resolving an alert lets the next scan raise the condition again", async () => {
        const employee = await newTroubledEmployee();
        await AlertService.runScan();
        const first = (await activeFor(employee.id)).find(
            (a) => a.dedupe_key === `NEG_PERF:${employee.id}`,
        )!;

        await prisma.alerts.update({ where: { id: first.id }, data: { status: "RESOLVED" } });
        await AlertService.runScan();

        const again = (await activeFor(employee.id)).find(
            (a) => a.dedupe_key === `NEG_PERF:${employee.id}`,
        );
        expect(again).toBeDefined();
        expect(again!.id).not.toBe(first.id);
    });

    test("a repeat scan finds the existing alert instead of adding another", async () => {
        const employee = await newTroubledEmployee();
        await AlertService.runScan();
        const before = (await activeFor(employee.id)).length;
        await AlertService.runScan();
        expect((await activeFor(employee.id)).length).toBe(before);
    });
});

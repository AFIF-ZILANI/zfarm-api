import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import prisma from "@lib/db";
import { houseNumber } from "@lib/test-fixtures";
import { MortalityLogService } from "./mortality-log.service";
import { WeightRecordService } from "./weight-record.service";
import { MedicationService } from "./medication.service";
import { EnvironmentRecordService } from "./environment-record.service";

// A CLOSED batch's books are final (assertBatchOpen): its day-to-day logs are refused too, not just money rows.
let batchId: string;
let houseId: string;
let profileId: string;

describe("day-to-day logs on a CLOSED batch", () => {
    beforeAll(async () => {
        houseId = (await prisma.houses.create({ data: { name: "Closed Logs House", type: "BROODER", number: houseNumber() } })).id;
        profileId = (
            await prisma.profiles.create({
                data: { name: "Closed Logs", mobile: `+880${Math.floor(1e9 + Math.random() * 8e9)}`, role: "ADMIN" },
            })
        ).id;
        batchId = (
            await prisma.batches.create({
                data: {
                    batch_code: `CLOSED-LOGS-${crypto.randomUUID()}`,
                    breed: "CLASSIC",
                    expected_selling_date: new Date(Date.now() + 30 * 86400_000),
                    initial_chick_count: 100,
                    status: "CLOSED",
                },
            })
        ).id;
    });

    afterAll(async () => {
        // Nothing should have been written; clean up in case a guard regressed.
        await prisma.mortalityLog.deleteMany({ where: { batch_id: batchId } });
        await prisma.weightRecords.deleteMany({ where: { batch_id: batchId } });
        await prisma.medications.deleteMany({ where: { batch_id: batchId } });
        await prisma.environmentRecords.deleteMany({ where: { batch_id: batchId } });
        await prisma.batches.delete({ where: { id: batchId } });
        await prisma.houses.delete({ where: { id: houseId } });
        await prisma.profiles.delete({ where: { id: profileId } });
    });

    test("mortality is refused", async () => {
        await expect(
            MortalityLogService.create({ batch_id: batchId, house_id: houseId, count_died: 1, date: new Date(), recorded_by_id: profileId }),
        ).rejects.toThrow(/finalised/);
    });

    test("weight is refused", async () => {
        await expect(
            WeightRecordService.create({ batch_id: batchId, house_id: houseId, average_wt_grams: 900, sample_size: 10, date: new Date(), measured_by_id: profileId }),
        ).rejects.toThrow(/finalised/);
    });

    test("medication is refused", async () => {
        await expect(
            MedicationService.create({ batch_id: batchId, medicine_name: "Vit C", dosage: "1g", administered_by_id: profileId }),
        ).rejects.toThrow(/finalised/);
    });

    test("environment is refused", async () => {
        await expect(
            EnvironmentRecordService.create({
                batch_id: batchId,
                house_id: houseId,
                temperature_c: 30,
                humidity_percent: 60,
                ammonia_ppm: 5,
                co2_ppm: 800,
                air_pressure_hpa: 1010,
                time_period: "MORNING",
                recorded_by_id: profileId,
            }),
        ).rejects.toThrow(/finalised/);
    });
});

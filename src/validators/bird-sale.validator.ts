import { z } from "zod";
import { paginationQuerySchema } from "@lib/pagination";

export const createBirdSaleSchema = z
    .object({
        // One per attempt, sent by the web form: a resend (double click, two tabs) gets back the bird sale
        // that attempt already saved instead of saving another.
        client_key: z.string().uuid().optional(),
        batch_id: z.string().uuid(),
        // One house, or a split across several: give house_id for a single-house sale, or houses
        // with how many birds came from each. Exactly one of the two.
        house_id: z.string().uuid().optional(),
        houses: z
            .array(
                z.object({
                    house_id: z.string().uuid(),
                    birds_count: z.coerce.number().int().positive("Bird count must be positive"),
                }),
            )
            .min(1)
            .optional(),
        customer_id: z.string().uuid().optional(),
        sale_date: z.coerce.date(),
        grade: z.enum(["HIGH", "LOW", "CULL"]),
        male_count: z.coerce.number().int().nonnegative().optional(),
        female_count: z.coerce.number().int().nonnegative().optional(),
        birds_count: z.coerce.number().int().positive("Bird count must be positive"),
        // Regional fields (dholta/katha) kept exactly as-is, not derived --
        // see full-schema-analysis.md: don't touch business meaning we
        // don't have full context on.
        dholta_in_g: z.coerce.number().nonnegative(),
        // crates; fractional when the last crate is part-filled and wasn't rounded
        total_katha: z.coerce.number().nonnegative(),
        avg_wt_per_katha_kg: z.coerce.number().positive().optional(),
        total_weight: z.coerce.number().positive("Total weight must be positive"),
        net_weight: z.coerce.number().positive("Net weight must be positive"),
        avg_weight_g: z.coerce.number().positive().optional(),
        price_per_kg: z.coerce.number().positive("Price per kg must be positive"),
        paid_amount: z.coerce.number().nonnegative().default(0),
        // Required when paid_amount > 0: which of the farm's accounts the money went into.
        paid_to_instrument_id: z.string().uuid().optional(),
        // optional, not .default(0): a default makes the parsed output type
        // required, which would force every in-process caller to pass it.
        discount_amount: z.coerce.number().nonnegative().optional(),
        // Outside help hired for the loading (catchers, carriers). Booked as a DIRECT LABOR expense on
        // the batch in the same transaction, and paid from labour_paid_from_instrument_id when given.
        labour_cost: z.coerce.number().positive().optional(),
        labour_paid_from_instrument_id: z.string().uuid().optional(),
    })
    .refine(
        (data) =>
            data.labour_cost !== undefined || data.labour_paid_from_instrument_id === undefined,
        {
            message: "Enter the labour cost before saying which account paid it",
            path: ["labour_cost"],
        },
    )
    .refine((data) => (data.house_id === undefined) !== (data.houses === undefined), {
        message: "Give either house_id or houses",
        path: ["house_id"],
    })
    .refine(
        (data) =>
            data.houses === undefined ||
            new Set(data.houses.map((h) => h.house_id)).size === data.houses.length,
        { message: "Each house can appear only once", path: ["houses"] },
    )
    .refine(
        (data) =>
            data.houses === undefined ||
            data.houses.reduce((sum, h) => sum + h.birds_count, 0) === data.birds_count,
        { message: "The birds from each house must add up to birds_count", path: ["birds_count"] },
    )
    .refine(
        (data) =>
            data.male_count === undefined ||
            data.female_count === undefined ||
            data.male_count + data.female_count === data.birds_count,
        { message: "male_count + female_count must equal birds_count when both are given" },
    );

export const birdSalesSummaryQuerySchema = z.object({
    batch_id: z.string().uuid().optional(),
    customer_id: z.string().uuid().optional(),
    date_from: z.coerce.date().optional(),
    date_to: z.coerce.date().optional(),
    grade: z.enum(["HIGH", "LOW", "CULL"]).optional(),
});

// Extended from the summary shape so the two filter sets can never drift.
export const listBirdSalesQuerySchema = paginationQuerySchema.extend(
    birdSalesSummaryQuerySchema.shape,
);

export type CreateBirdSaleInput = z.infer<typeof createBirdSaleSchema> & { recorded_by_id: string };
export type ListBirdSalesQuery = z.infer<typeof listBirdSalesQuerySchema>;
export type BirdSalesSummaryQuery = z.infer<typeof birdSalesSummaryQuerySchema>;

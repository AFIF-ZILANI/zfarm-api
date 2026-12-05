import { z } from "zod";
import { paginationQuerySchema } from "@lib/pagination";
import { resourceCategorySchema } from "@lib/enums";

const stockUnitStatus = z.enum([
    "UNASSIGNED",
    "PRINTED",
    "BOUND",
    "IN_USE",
    "CONSUMED",
    "DISPOSED",
]);

// SOLD is only ever set by scanning the unit out on a QR sale (/sale-scans), never by hand.
const listableStockUnitStatus = z.enum([...stockUnitStatus.options, "SOLD"]);

export const provisionStockUnitsSchema = z.object({
    count: z.coerce
        .number()
        .int()
        .positive()
        .max(1170, "Provision at most 1170 codes (10 A4 pages) at a time"),
});

export const markPrintedStockUnitsSchema = z.object({
    ids: z.array(z.string().uuid()).min(1).max(1170),
});

export const bindStockUnitSchema = z.object({
    purchase_item_id: z.string().uuid(),
    // Field app only, and only the first bind of a lot: how many bottles it splits into.
    unit_count: z.number().int().min(1).max(10000).optional(),
    // Optional, not required: the column is nullable (137 units predate it) and
    // the web dashboard's bind dialog posts only purchase_item_id. The field app
    // always sends it -- deliveries land at the farm gate, and FEATURES.md
    // §3.3/§4 name this as the accountability field for that.
});

export const relocateStockUnitSchema = z.object({
    // null/omitted = return to the warehouse
    house_id: z.string().uuid().nullable().optional(),
    idempotency_key: z.string().min(1).optional(),
    // Links this event to the aggregate StockTransfer (and its StockLedger rows) it was part of.
    stock_transfer_id: z.string().uuid().optional(),
});

/** "Use an item": START opens a unit (no log); FINISH logs what was left in it and marks it used up. */
export const useStockUnitSchema = z.object({
    action: z.enum(["START", "FINISH"]),
    house_id: z.string().uuid(),
    batch_id: z.string().uuid().optional(),
    date: z.coerce.date(),
    idempotency_key: z.string().min(1).optional(),
    // Stock count: move the unit into house_id first when it is recorded somewhere else.
    move_here: z.boolean().optional(),
});

/** Most units one bulk call takes: each is its own transaction, and the request has to finish inside TIMEOUT_MS. */
export const BULK_MAX_UNITS = 25;

/**
 * Stock count: one action for many missing units in one request. Same rules as /use, /relocate and
 * /dispose, each unit in its own transaction, answered per unit -- one unit refused doesn't undo the rest.
 * FINISH / START also move the unit into house_id first (the count found it somewhere else).
 */
export const bulkStockUnitActionSchema = z
    .object({
        action: z.enum(["FINISH", "START", "MOVE", "RETURN", "DISPOSE"]),
        house_id: z.string().uuid().optional(),
        // When it was used up (FINISH): an instant; the server files it under the farm day it falls on.
        date: z.coerce.date().optional(),
        units: z
            .array(
                z.object({
                    id: z.string().uuid(),
                    // Kept by the client across retries, so tapping again after a dropped connection can't
                    // record a unit twice.
                    idempotency_key: z.string().min(1).optional(),
                }),
            )
            .min(1)
            .max(BULK_MAX_UNITS),
    })
    .superRefine((v, ctx) => {
        if (["FINISH", "START", "MOVE"].includes(v.action) && !v.house_id)
            ctx.addIssue({ code: "custom", path: ["house_id"], message: "house_id is required for this action" });
        if (v.action === "FINISH" && !v.date)
            ctx.addIssue({ code: "custom", path: ["date"], message: "date is required to mark units used up" });
    });

/** Stock count: every unit that should be at one place right now. */
export const atLocationQuerySchema = z.object({
    location_type: z.enum(["WAREHOUSE", "HOUSE"]),
    location_id: z.string().uuid(),
    item_id: z.string().uuid().optional(),
});

export const setStockUnitStatusSchema = z.object({
    status: stockUnitStatus,
});

export const listStockUnitsQuerySchema = paginationQuerySchema.extend({
    status: listableStockUnitStatus.optional(),
    house_id: z.string().uuid().optional(),
    category: resourceCategorySchema.optional(),
    // The purchase line (lot) the units are bound to -- the purchase page's per-line code list.
    purchase_item_id: z.string().uuid().optional(),
    // Every code of one catalog item, across all its lots -- the item catalog's codes sheet.
    item_id: z.string().uuid().optional(),
    // Free-text search over the unit id (which IS the QR payload) -- accepts a full
    // scanned id or a fragment. Substring match, so it's not a uuid.
    q: z.string().trim().min(1).optional(),
});

export type ProvisionStockUnitsInput = z.infer<typeof provisionStockUnitsSchema>;
export type MarkPrintedStockUnitsInput = z.infer<typeof markPrintedStockUnitsSchema>;
export type BindStockUnitInput = z.infer<typeof bindStockUnitSchema> & { bound_by_id?: string };
export type RelocateStockUnitInput = z.infer<typeof relocateStockUnitSchema>;
export type UseStockUnitInput = z.infer<typeof useStockUnitSchema> & { recorded_by_id: string };
export type SetStockUnitStatusInput = z.infer<typeof setStockUnitStatusSchema>;
export type BulkStockUnitActionInput = z.infer<typeof bulkStockUnitActionSchema> & { recorded_by_id: string };
export type AtLocationQuery = z.infer<typeof atLocationQuerySchema>;
export type ListStockUnitsQuery = z.infer<typeof listStockUnitsQuerySchema>;

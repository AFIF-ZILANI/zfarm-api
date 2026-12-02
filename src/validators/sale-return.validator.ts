import { z } from "zod";

/** One sale line coming back. Bought stock and farm-made lines name a quantity in the line's own unit; a QR line
 * names the scanned bottles brought back and/or how many packs not yet scanned to drop. */
const returnLine = z
    .object({
        sale_item_id: z.string().uuid(),
        // SaleItem.quantity is numeric(10,3).
        quantity: z.coerce
            .number()
            .positive("Enter how much came back")
            .multipleOf(0.001, "Use at most 3 decimal places")
            .optional(),
        bottle_ids: z.array(z.string().uuid()).optional(),
        unscanned: z.coerce.number().int().min(0).optional(),
    })
    .refine((l) => l.quantity !== undefined || l.bottle_ids?.length || l.unscanned, {
        message: "Say how much of this line came back",
        path: ["quantity"],
    })
    .refine((l) => !l.bottle_ids || new Set(l.bottle_ids).size === l.bottle_ids.length, {
        message: "A bottle is named twice",
        path: ["bottle_ids"],
    });

// Needed only when the credit is more than the sale still owes: the rest was paid and goes back.
const moneyBack = z
    .discriminatedUnion("how", [
        z.object({ how: z.literal("REFUND"), instrument_id: z.string().uuid() }),
        z.object({ how: z.literal("ADVANCE") }),
    ])
    .optional();

export const createSaleReturnSchema = z.object({
    return_date: z.coerce.date(),
    reason: z.string().trim().min(1, "Say why it came back"),
    lines: z
        .array(returnLine)
        .min(1, "Pick at least one line")
        .refine((ls) => new Set(ls.map((l) => l.sale_item_id)).size === ls.length, {
            message: "A line is named twice",
        }),
    money_back: moneyBack,
    // One per attempt from the web form, so a resend (double click, two tabs) returns the first save.
    client_key: z.string().uuid().optional(),
});

/** Cancelling takes back every line's remainder, so there are no lines to pick. */
export const cancelSaleSchema = z.object({
    return_date: z.coerce.date(),
    reason: z.string().trim().min(1, "Say why the sale is cancelled"),
    money_back: moneyBack,
});

export type CreateSaleReturnInput = z.infer<typeof createSaleReturnSchema>;
export type CancelSaleInput = z.infer<typeof cancelSaleSchema>;

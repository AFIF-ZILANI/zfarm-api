import { z } from "zod";
import { paginationQuerySchema } from "@lib/pagination";
import { unitSchema, resourceCategorySchema } from "@lib/enums";
import { discountFields, discountRefine, discountRefineMessage } from "@lib/discount";

/** A line saved without a price can't carry a discount: there is nothing yet to take it off. */
export const noDiscountWithoutPrice = (l: { unit_price?: number | undefined; discount_type?: unknown }) =>
    l.unit_price !== undefined || l.discount_type === undefined;
export const noDiscountWithoutPriceMessage = {
    message: "Set the price before a discount on this line",
    path: ["discount_value"],
};

const saleItemInput = z
    .object({
        item_id: z.string().uuid(),
        quantity: z.coerce.number().positive("Quantity must be positive"),
        // Required except on QR (CODED) lines, where quantity is a count of packs and the unit only names the
        // pack (Bottle, Pouch) -- each scanned pack carries its own size.
        unit: unitSchema.optional(),
        // Left out = "price later" (docs/superpowers/specs/2026-12-25-price-later-sales-design.md).
        unit_price: z.coerce.number().positive("Unit price must be positive").optional(),
        ...discountFields,
    })
    .refine(discountRefine, discountRefineMessage)
    .refine(noDiscountWithoutPrice, noDiscountWithoutPriceMessage);

export const saleKindSchema = z.enum(["CODED", "STOCK", "FARM_MADE"]);

export const createSaleSchema = z
    .object({
        // One kind per sale: QR bottles (scanned out later on mobile), bought stock, or farm-made.
        // Defaults to STOCK so a client from before kinds (an old web bundle) still records stock sales; anything
        // else it sends is then refused by the kind check rather than mis-recorded.
        kind: saleKindSchema.default("STOCK"),
        // One per attempt, sent by the web form: a resend (double click, two tabs) gets back the sale
        // that attempt already saved instead of saving another.
        client_key: z.string().uuid().optional(),
        // Optional: the batch whose books this sale belongs to (litter after the flock is sold).
        batch_id: z.string().uuid().optional(),
        customer_id: z.string().uuid().optional(),
        sale_date: z.coerce.date(),
        // STOCK sales only: stock leaves this warehouse; the sale is refused if it holds less than is being sold.
        warehouse_id: z.string().uuid().optional(),
        paid_amount: z.coerce.number().nonnegative().default(0),
        // Required when paid_amount > 0: which of the farm's accounts the money went into.
        paid_to_instrument_id: z.string().uuid().optional(),
        // Details of the payment taken at the sale; it defaults to the sale date.
        payment_date: z.coerce.date().optional(),
        payment_transaction_ref: z.string().trim().min(1).optional(),
        payment_note: z.string().trim().min(1).optional(),
        // On the whole sale, after each line's own discount.
        ...discountFields,
        items: z.array(saleItemInput).min(1, "At least one item is required"),
    })
    .refine(discountRefine, discountRefineMessage);

export const salesSummaryQuerySchema = z.object({
    customer_id: z.string().uuid().optional(),
    date_from: z.coerce.date().optional(),
    date_to: z.coerce.date().optional(),
    item_category: resourceCategorySchema.optional(),
    kind: saleKindSchema.optional(),
});

/** What the Record sale form can offer: sealed bottles per QR item, or one warehouse's balance per stock item. */
export const sellableQuerySchema = z
    .object({ kind: z.enum(["CODED", "STOCK"]), warehouse_id: z.string().uuid().optional() })
    .refine((q) => q.kind !== "STOCK" || q.warehouse_id !== undefined, {
        message: "warehouse_id is required for bought stock",
        path: ["warehouse_id"],
    });

/** The list's status filter. Money statuses read the sale as lib/sale-money.ts does (true paid and due, net of
 * returns); a sale returned in full is none of UNPAID / PART_PAID / PAID. WAITING_SCAN = QR sales with packs still to scan. */
export const saleListStatusSchema = z.enum([
    "PRICE_PENDING",
    "UNPAID",
    "PART_PAID",
    "PAID",
    "CANCELLED",
    "WAITING_SCAN",
]);

// Extended from the summary shape so the two filter sets can never drift; status is the list's own -- the KPI
// row is the whole set and takes no status.
export const listSalesQuerySchema = paginationQuerySchema
    .extend(salesSummaryQuerySchema.shape)
    .extend({ status: saleListStatusSchema.optional() });

/** Pricing a price-later sale: every unpriced line at once, and the bill discount if any. */
export const setSalePricesSchema = z
    .object({
        lines: z
            .array(
                z
                    .object({
                        id: z.string().uuid(),
                        unit_price: z.coerce.number().positive("Unit price must be positive"),
                        ...discountFields,
                    })
                    .refine(discountRefine, discountRefineMessage),
            )
            .min(1, "Set at least one price"),
        ...discountFields,
    })
    .refine(discountRefine, discountRefineMessage);
export type SetSalePricesInput = z.infer<typeof setSalePricesSchema>;

export type CreateSaleInput = z.infer<typeof createSaleSchema> & { recorded_by_id: string };
export type ListSalesQuery = z.infer<typeof listSalesQuerySchema>;
export type SalesSummaryQuery = z.infer<typeof salesSummaryQuerySchema>;
export type SellableQuery = z.infer<typeof sellableQuerySchema>;

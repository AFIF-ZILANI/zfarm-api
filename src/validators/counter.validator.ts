import { z } from "zod";
import { unitSchema } from "@lib/enums";
import { discountTypeSchema } from "@lib/discount";
import { noDiscountWithoutPrice as lineRule, noDiscountWithoutPriceMessage } from "@validators/sale.validator";

const noDiscountWithoutPrice = (l: { unit_price?: number | undefined; discount?: unknown }) =>
    lineRule({ unit_price: l.unit_price, discount_type: l.discount });

const discount = z.object({ type: discountTypeSchema, value: z.coerce.number().nonnegative() });
// Left out = "price later": set on the sale afterwards (PATCH /counter/sales/:id/prices).
const unitPrice = z.coerce.number().positive("Unit price must be positive").optional();

/** Save on the counter: everything the phone's basket holds, in one request. One QR line per item (the phone
 *  groups scanned bottles by item); each scanned bottle is named so it can be checked and taken out. */
export const counterSaleSchema = z
    .object({
        // One per Save attempt: a resend (lost response) gets the same bill back instead of saving twice.
        client_key: z.string().uuid(),
        sale_date: z.coerce.date(),
        customer_id: z.string().uuid().optional(),
        // Required when there are stock lines: where the stock leaves from.
        warehouse_id: z.string().uuid().optional(),
        qr_lines: z
            .array(
                z.object({
                    item_id: z.string().uuid(),
                    unit_price: unitPrice,
                    discount: discount.optional(),
                    stock_unit_ids: z.array(z.string().uuid()).min(1),
                }).refine(noDiscountWithoutPrice, noDiscountWithoutPriceMessage),
            )
            .default([]),
        stock_lines: z
            .array(
                z.object({
                    item_id: z.string().uuid(),
                    unit: unitSchema,
                    quantity: z.coerce.number().positive("Quantity must be positive"),
                    unit_price: unitPrice,
                    discount: discount.optional(),
                }).refine(noDiscountWithoutPrice, noDiscountWithoutPriceMessage),
            )
            .default([]),
        // On the whole bill, after each line's own.
        discount: discount.optional(),
        paid_amount: z.coerce.number().nonnegative().default(0),
        // Required when paid_amount > 0: which of the farm's accounts the money went into.
        paid_to_instrument_id: z.string().uuid().optional(),
        note: z.string().trim().min(1).optional(),
    })
    .refine((d) => d.qr_lines.length + d.stock_lines.length > 0, {
        message: "Add at least one item",
        path: ["qr_lines"],
    })
    .refine((d) => d.stock_lines.length === 0 || d.warehouse_id !== undefined, {
        message: "Choose the warehouse the stock comes from",
        path: ["warehouse_id"],
    });

export type CounterSaleInput = z.infer<typeof counterSaleSchema>;

export const counterStockItemsQuerySchema = z.object({ warehouse_id: z.string().uuid() });
export const counterCustomersQuerySchema = z.object({ search: z.string().trim().optional() });
export type CounterStockItemsQuery = z.infer<typeof counterStockItemsQuerySchema>;
export type CounterCustomersQuery = z.infer<typeof counterCustomersQuerySchema>;

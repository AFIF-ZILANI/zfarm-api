import { z } from "zod";
import { openingSchema, removePaymentSchema, taka } from "@validators/supplier-payment.validator";

// Same rules as a supplier's: whole paisa, a reason to remove, an old balance never below zero.
export { openingSchema, removePaymentSchema };

const common = {
    amount: taka,
    payment_date: z.coerce.date(),
    // The farm account the money landed in (a receipt) or left from (a refund).
    instrument_id: z.string().uuid(),
    transaction_ref: z.string().trim().min(1).optional(),
    note: z.string().trim().min(1).optional(),
};

/** One thing an amount settles: a sale, a bird sale, or (ref_id null) the customer's old balance. */
const target = z
    .object({
        ref_type: z.enum(["SALE", "BIRD_SALE", "CUSTOMER_OPENING"]),
        ref_id: z.string().uuid().nullable().default(null),
        amount: taka,
    })
    .refine((t) => (t.ref_type === "CUSTOMER_OPENING") === (t.ref_id === null), {
        path: ["ref_id"],
        message: "Name the sale this settles, or leave it empty for the old balance",
    });

/** What each part settles; whatever it doesn't name stays an advance. Omitted: oldest dues first. */
export const receiveInput = z.object({
    ...common,
    split: z.array(target).max(500).optional(),
    client_key: z.string().uuid().optional(),
});

/** Settles one due from the advance the customer holds. */
export const useAdvanceSchema = target;

/** Money the farm gives back, out of the advance the customer holds. */
export const refundSchema = z.object(common);

export type Target = z.infer<typeof target>;
export type ReceiveInput = z.infer<typeof receiveInput> & { recorded_by_id: string };
export type UseAdvanceInput = z.infer<typeof useAdvanceSchema>;
export type RefundInput = z.infer<typeof refundSchema> & { recorded_by_id: string };
export type { OpeningInput, RemovePaymentInput } from "@validators/supplier-payment.validator";

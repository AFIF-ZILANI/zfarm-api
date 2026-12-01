import { z } from "zod";
import { paginationQuerySchema } from "@lib/pagination";

const assetStatus = z.enum(["ACTIVE", "RETIRED", "DISPOSED"]);

export const createAssetSchema = z.object({
    stock_unit_id: z.string({ message: "Pick the equipment's QR code" }).uuid("Pick the equipment's QR code"),
    name: z.string().trim().min(1, "Give the asset a name"),
    purchase_cost: z.coerce
        .number({ message: "Enter what the asset cost" })
        .positive("Cost must be more than ৳0"),
    purchase_date: z.coerce.date({ message: "Enter the purchase date" }),
    useful_life_batches: z.coerce
        .number({ message: "Enter the useful life in batches" })
        .int("Useful life must be a whole number of batches")
        .positive("Useful life must be at least 1 batch"),
    farm_wide: z.boolean().optional(),
});

export const updateAssetSchema = z
    .object({
        useful_life_batches: z.coerce
            .number({ message: "Enter the useful life in batches" })
            .int("Useful life must be a whole number of batches")
            .positive("Useful life must be at least 1 batch")
            .optional(),
        farm_wide: z.boolean().optional(),
    })
    .refine((v) => v.useful_life_batches !== undefined || v.farm_wide !== undefined, {
        message: "Nothing to change",
    });

export const updateAssetStatusSchema = z.object({
    status: assetStatus,
});

export const listAssetsQuerySchema = paginationQuerySchema.extend({
    status: assetStatus.optional(),
});

export type CreateAssetInput = z.infer<typeof createAssetSchema>;
export type UpdateAssetInput = z.infer<typeof updateAssetSchema>;
export type UpdateAssetStatusInput = z.infer<typeof updateAssetStatusSchema>;
export type ListAssetsQuery = z.infer<typeof listAssetsQuerySchema>;

import { Hono } from "hono";
import { zValidatorRfc7807 } from "@lib/validator";
import { CustomerController } from "@controllers/customer.controller";
import { CustomerPaymentController } from "@controllers/customer-payment.controller";
import {
    openingSchema,
    receiveInput,
    refundSchema,
    removePaymentSchema,
    useAdvanceSchema,
} from "@validators/customer-payment.validator";
import {
    createCustomerSchema,
    updateCustomerSchema,
    listCustomersQuerySchema,
} from "@validators/customer.validator";
import { statementQuerySchema } from "@validators/supplier-payment.validator";

export const customerRoutes = new Hono();

customerRoutes.get(
    "/",
    zValidatorRfc7807("query", listCustomersQuerySchema),
    CustomerController.getAll,
);
// Before /:id, which would take "balances" for an id.
customerRoutes.get("/balances", CustomerPaymentController.balances);
customerRoutes.get("/:id", CustomerController.getById);
customerRoutes.post(
    "/",
    zValidatorRfc7807("json", createCustomerSchema),
    CustomerController.create,
);
customerRoutes.patch(
    "/:id",
    zValidatorRfc7807("json", updateCustomerSchema),
    CustomerController.update,
);
customerRoutes.post("/:id/deactivate", CustomerController.deactivate);
customerRoutes.post("/:id/reactivate", CustomerController.reactivate);

// Money with the customer -- admin only: no employee rule in lib/permissions.ts names /customers.
customerRoutes.get("/:id/dues", CustomerPaymentController.dues);
customerRoutes.get(
    "/:id/statement",
    zValidatorRfc7807("query", statementQuerySchema),
    CustomerPaymentController.statement,
);
customerRoutes.post(
    "/:id/payments",
    zValidatorRfc7807("json", receiveInput),
    CustomerPaymentController.receive,
);
customerRoutes.post(
    "/:id/payments/:paymentId/remove",
    zValidatorRfc7807("json", removePaymentSchema),
    CustomerPaymentController.remove,
);
customerRoutes.post(
    "/:id/use-advance",
    zValidatorRfc7807("json", useAdvanceSchema),
    CustomerPaymentController.useAdvance,
);
customerRoutes.post(
    "/:id/refunds",
    zValidatorRfc7807("json", refundSchema),
    CustomerPaymentController.refund,
);
customerRoutes.patch(
    "/:id/opening",
    zValidatorRfc7807("json", openingSchema),
    CustomerPaymentController.setOpening,
);

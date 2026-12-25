import { Hono } from "hono";
import { zValidatorRfc7807 } from "@lib/validator";
import { CounterController } from "@controllers/counter.controller";
import { createCustomerSchema } from "@validators/customer.validator";
import { setSalePricesSchema } from "@validators/sale.validator";
import {
    counterCustomersQuerySchema,
    counterSaleSchema,
    counterStockItemsQuerySchema,
} from "@validators/counter.validator";

// Manager level in lib/permissions.ts: the phone's counter-sale screens. Money here is limited to what the screens
// need (purchase cost of what is sold, the manager's own sales); /sales and /payment-instruments stay admin-only.
export const counterRoutes = new Hono();

counterRoutes.get("/units/:id", CounterController.unit);
counterRoutes.get(
    "/stock-items",
    zValidatorRfc7807("query", counterStockItemsQuerySchema),
    CounterController.stockItems,
);
counterRoutes.get(
    "/customers",
    zValidatorRfc7807("query", counterCustomersQuerySchema),
    CounterController.customers,
);
counterRoutes.post(
    "/customers",
    zValidatorRfc7807("json", createCustomerSchema),
    CounterController.createCustomer,
);
counterRoutes.get("/accounts", CounterController.accounts);
counterRoutes.post("/sales", zValidatorRfc7807("json", counterSaleSchema), CounterController.createSale);
counterRoutes.get("/sales", CounterController.recentSales);
counterRoutes.get("/sales/:id", CounterController.saleDetail);
counterRoutes.patch(
    "/sales/:id/prices",
    zValidatorRfc7807("json", setSalePricesSchema),
    CounterController.setPrices,
);

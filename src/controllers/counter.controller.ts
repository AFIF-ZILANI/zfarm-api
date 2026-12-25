import type { Context } from "hono";
import { getActorId } from "@lib/current-actor";
import { withHandler } from "@lib/helper";
import { sendSuccess } from "@lib/response";
import { getValid } from "@lib/valid";
import { CounterService } from "@services/counter.service";
import { CounterSaleService } from "@services/counter-sale.service";
import { SaleService } from "@services/sale.service";
import type { SetSalePricesInput } from "@validators/sale.validator";
import type { CreateCustomerInput } from "@validators/customer.validator";
import type {
    CounterCustomersQuery,
    CounterSaleInput,
    CounterStockItemsQuery,
} from "@validators/counter.validator";

/** The phone's counter screens, for managers. See docs/superpowers/specs/2026-12-03-mobile-counter-sale-design.md. */
export const CounterController = {
    async unit(c: Context) {
        return withHandler(c, async () =>
            sendSuccess(c, await CounterService.unit(c.req.param("id") ?? ""), "Pack looked up"),
        );
    },

    async stockItems(c: Context) {
        return withHandler(c, async () => {
            const { warehouse_id } = getValid<CounterStockItemsQuery>(c, "query");
            return sendSuccess(c, await CounterService.stockItems(warehouse_id), "Stock items fetched");
        });
    },

    async customers(c: Context) {
        return withHandler(c, async () => {
            const { search } = getValid<CounterCustomersQuery>(c, "query");
            return sendSuccess(c, await CounterService.customers(search), "Customers fetched");
        });
    },

    async createCustomer(c: Context) {
        return withHandler(c, async () => {
            const made = await CounterService.createCustomer(getValid<CreateCustomerInput>(c, "json"));
            return sendSuccess(c, made, "Customer created", 201);
        });
    },

    async accounts(c: Context) {
        return withHandler(c, async () =>
            sendSuccess(c, await CounterService.accounts(), "Accounts fetched"),
        );
    },

    async createSale(c: Context) {
        return withHandler(c, async () => {
            const result = await CounterSaleService.create(
                getValid<CounterSaleInput>(c, "json"),
                await getActorId(c),
            );
            return sendSuccess(c, result, "Sale saved", 201);
        });
    },

    /** A manager prices one of their own price-later sales. */
    async setPrices(c: Context) {
        return withHandler(c, async () => {
            const actor = await getActorId(c);
            const result = await SaleService.setPrices(
                c.req.param("id") ?? "",
                getValid<SetSalePricesInput>(c, "json"),
                actor,
                actor,
            );
            return sendSuccess(c, result, "Prices set");
        });
    },

    async recentSales(c: Context) {
        return withHandler(c, async () =>
            sendSuccess(c, await CounterSaleService.recent(await getActorId(c)), "Sales fetched"),
        );
    },

    async saleDetail(c: Context) {
        return withHandler(c, async () =>
            sendSuccess(
                c,
                await CounterSaleService.detail(c.req.param("id") ?? "", await getActorId(c)),
                "Sale fetched",
            ),
        );
    },
};

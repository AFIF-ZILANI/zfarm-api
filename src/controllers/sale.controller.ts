import type { Context } from "hono";
import { getActorId } from "@lib/current-actor";
import { withHandler } from "@lib/helper";
import { sendSuccess, sendList } from "@lib/response";
import { getValid } from "@lib/valid";
import { SaleService } from "@services/sale.service";
import { SaleReturnService } from "@services/sale-return.service";
import type { CancelSaleInput, CreateSaleReturnInput } from "@validators/sale-return.validator";
import type {
    SetSalePricesInput,
    CreateSaleInput,
    ListSalesQuery,
    SalesSummaryQuery,
    SellableQuery,
} from "@validators/sale.validator";

export const SaleController = {
    async getAll(c: Context) {
        return withHandler(c, async () => {
            const query = getValid<ListSalesQuery>(c, "query");
            const { sales, meta } = await SaleService.getAll(query);
            return sendList(c, sales, meta, "Sales fetched successfully");
        });
    },

    async summary(c: Context) {
        return withHandler(c, async () => {
            const query = getValid<SalesSummaryQuery>(c, "query");
            const summary = await SaleService.summary(query);
            return sendSuccess(c, summary, "Sales summary computed");
        });
    },

    async sellable(c: Context) {
        return withHandler(c, async () => {
            const rows = await SaleService.sellable(getValid<SellableQuery>(c, "query"));
            return sendSuccess(c, rows, "Sellable stock fetched");
        });
    },

    async getById(c: Context) {
        return withHandler(c, async () => {
            const sale = await SaleService.getById(c.req.param("id") ?? "");
            return sendSuccess(c, sale, "Sale fetched successfully");
        });
    },

    async create(c: Context) {
        return withHandler(c, async () => {
            const body = {
                ...getValid<CreateSaleInput>(c, "json"),
                recorded_by_id: await getActorId(c),
            };
            const sale = await SaleService.create(body);
            return sendSuccess(c, sale, "Sale recorded", 201);
        });
    },

    async createReturn(c: Context) {
        return withHandler(c, async () => {
            const saleReturn = await SaleReturnService.create(
                c.req.param("id") ?? "",
                getValid<CreateSaleReturnInput>(c, "json"),
                await getActorId(c),
            );
            return sendSuccess(c, saleReturn, "Return recorded", 201);
        });
    },

    async cancel(c: Context) {
        return withHandler(c, async () => {
            const saleReturn = await SaleReturnService.cancel(
                c.req.param("id") ?? "",
                getValid<CancelSaleInput>(c, "json"),
                await getActorId(c),
            );
            return sendSuccess(c, saleReturn, "Sale cancelled", 201);
        });
    },

    async setPrices(c: Context) {
        return withHandler(c, async () => {
            const result = await SaleService.setPrices(
                c.req.param("id") ?? "",
                getValid<SetSalePricesInput>(c, "json"),
                await getActorId(c),
            );
            return sendSuccess(c, result, "Prices set");
        });
    },
};

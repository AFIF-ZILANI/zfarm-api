import type { Context } from "hono";
import { getActorId } from "@lib/current-actor";
import { withHandler } from "@lib/helper";
import { sendSuccess } from "@lib/response";
import { getValid } from "@lib/valid";
import { CustomerPaymentService } from "@services/customer-payment.service";
import { CustomerStatementService } from "@services/customer-statement.service";
import type {
    OpeningInput,
    ReceiveInput,
    RefundInput,
    RemovePaymentInput,
    UseAdvanceInput,
} from "@validators/customer-payment.validator";
import type { StatementQuery } from "@validators/supplier-payment.validator";

const id = (c: Context) => c.req.param("id") ?? "";

export const CustomerPaymentController = {
    async statement(c: Context) {
        return withHandler(c, async () => {
            const query = getValid<StatementQuery>(c, "query");
            const data = await CustomerStatementService.statement(id(c), query);
            return sendSuccess(c, data, "Customer statement fetched");
        });
    },

    async balances(c: Context) {
        return withHandler(c, async () =>
            sendSuccess(c, await CustomerPaymentService.balances(), "Customer balances fetched"),
        );
    },

    async dues(c: Context) {
        return withHandler(c, async () =>
            sendSuccess(c, await CustomerPaymentService.dues(id(c)), "Customer dues fetched"),
        );
    },

    async receive(c: Context) {
        return withHandler(c, async () => {
            const body = {
                ...getValid<ReceiveInput>(c, "json"),
                recorded_by_id: await getActorId(c),
            };
            return sendSuccess(
                c,
                await CustomerPaymentService.receive(id(c), body),
                "Payment received",
                201,
            );
        });
    },

    async useAdvance(c: Context) {
        return withHandler(c, async () => {
            const body = getValid<UseAdvanceInput>(c, "json");
            const result = await CustomerPaymentService.useAdvance(
                id(c),
                body,
                await getActorId(c),
            );
            return sendSuccess(c, result, "Advance used");
        });
    },

    async refund(c: Context) {
        return withHandler(c, async () => {
            const body = {
                ...getValid<RefundInput>(c, "json"),
                recorded_by_id: await getActorId(c),
            };
            return sendSuccess(
                c,
                await CustomerPaymentService.refund(id(c), body),
                "Refund recorded",
                201,
            );
        });
    },

    async remove(c: Context) {
        return withHandler(c, async () => {
            const { reason } = getValid<RemovePaymentInput>(c, "json");
            const payment = c.req.param("paymentId") ?? "";
            await CustomerPaymentService.remove(id(c), payment, reason, await getActorId(c));
            return sendSuccess(c, null, "Customer payment removed");
        });
    },

    async setOpening(c: Context) {
        return withHandler(c, async () => {
            const body = getValid<OpeningInput>(c, "json");
            const customer = await CustomerPaymentService.setOpening(
                id(c),
                body,
                await getActorId(c),
            );
            return sendSuccess(c, customer, "Old balance saved");
        });
    },
};

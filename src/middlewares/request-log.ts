import type { Context, Next } from "hono";
import { routePath } from "hono/route";
import { log } from "@lib/logger";

/** One line per finished request. The query string is left out: searches carry names and phones. */
export async function requestLog(c: Context, next: Next) {
    const start = performance.now();
    await next();
    const status = c.res.status;
    log[status >= 500 ? "error" : status >= 400 ? "warn" : "info"]("request", {
        method: c.req.method,
        path: c.req.path,
        route: routePath(c, -1), // "/api/items/:id", so requests group by endpoint
        status,
        duration_ms: Math.round(performance.now() - start),
    });
}

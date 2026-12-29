import { tryGetContext } from "hono/context-storage";
import type { AppEnv } from "../types/app";

// One JSON object per line on stdout/stderr, which systemd puts in the journal. Lines logged while
// serving a request carry its request_id and who made it, from any depth, with nothing passed around.
// Log ids only: never bodies, query strings, names, phone numbers or credentials.

type Level = "info" | "warn" | "error";

const describeError = (err: unknown, depth = 0): unknown => {
    if (!(err instanceof Error)) return String(err);
    const code = (err as { code?: unknown }).code;
    let { message, stack } = err;
    if (err.name === "PrismaClientValidationError") {
        // Its message quotes the whole query, values included. The last line is the actual complaint.
        message = message.trim().split("\n").at(-1) ?? "";
        const frames = stack?.split("\n").filter((l) => /^\s+at /.test(l)) ?? [];
        stack = [`${err.name}: ${message}`, ...frames].join("\n");
    }
    return {
        name: err.name,
        message,
        ...(typeof code === "string" && { code }),
        stack,
        ...(err.cause !== undefined && depth < 3 && { cause: describeError(err.cause, depth + 1) }),
    };
};

function write(level: Level, msg: string, fields: Record<string, unknown> = {}) {
    const vars = tryGetContext<AppEnv>()?.var;
    const { err, ...rest } = fields;
    const line = JSON.stringify({
        time: new Date().toISOString(),
        level,
        msg,
        request_id: vars?.requestId,
        profile_id: vars?.auth?.profile_id ?? vars?.device?.profile_id,
        device_id: vars?.device?.device_id,
        ...rest,
        ...(err !== undefined && { err: describeError(err) }),
    });
    if (level === "error") console.error(line);
    else console.log(line);
}

export const log = {
    info: (msg: string, fields?: Record<string, unknown>) => write("info", msg, fields),
    warn: (msg: string, fields?: Record<string, unknown>) => write("warn", msg, fields),
    error: (msg: string, fields?: Record<string, unknown>) => write("error", msg, fields),
};

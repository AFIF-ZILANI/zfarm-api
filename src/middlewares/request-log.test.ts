import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { contextStorage } from "hono/context-storage";
import { requestId } from "hono/request-id";
import { timeout } from "hono/timeout";
import prisma from "@lib/db";
import { log } from "@lib/logger";
import { withHandler } from "@lib/helper";
import { app } from "../App";
import type { AppEnv } from "../types/app";
import { requestLog } from "./request-log";

type Line = Record<string, unknown> & {
    msg: string;
    err?: { message: string; cause?: { message: string } };
};
const lines: Line[] = [];
let spies: { mockRestore(): void }[] = [];

beforeEach(() => {
    lines.length = 0;
    const capture = (s: string) => void lines.push(JSON.parse(s) as Line);
    spies = [
        spyOn(console, "log").mockImplementation(capture),
        spyOn(console, "error").mockImplementation(capture),
    ];
});
afterEach(() => spies.forEach((s) => s.mockRestore()));

describe("request logging", () => {
    test("an unexpected error is logged with its cause, the request id and the person", async () => {
        const api = new Hono<AppEnv>();
        api.use("*", contextStorage(), requestId(), requestLog);
        api.get("/things/:id", (c) => {
            c.set("auth", {
                profile_id: "p1",
                role: "ADMIN",
                employee_role: null,
                employee_id: null,
            });
            return withHandler(c, async () => {
                await Promise.resolve();
                log.info("deep inside");
                throw new Error("the real reason");
            });
        });
        const res = await api.request("/things/7", { headers: { "X-Request-Id": "abc-1" } });
        expect(res.status).toBe(500);
        expect(await res.text()).not.toContain("the real reason");
        expect(lines.map((l) => l.msg)).toEqual(["deep inside", "request failed", "request"]);
        for (const l of lines) expect(l).toMatchObject({ request_id: "abc-1", profile_id: "p1" });
        expect(lines[1]?.err?.cause?.message).toBe("the real reason");
        expect(lines[2]).toMatchObject({ level: "error", route: "/things/:id", status: 500 });
    });

    test("a timeout is a logged 504, not a crash in the error handler", async () => {
        const slow = new Hono<AppEnv>();
        slow.use("*", contextStorage(), requestId(), requestLog, timeout(10));
        slow.get("/slow", async (c) => {
            await Bun.sleep(100);
            return c.text("late");
        });
        // The real app's handler, on a route slow enough to trip it.
        slow.onError(
            (app as unknown as { errorHandler: Parameters<typeof slow.onError>[0] }).errorHandler,
        );
        const res = await slow.request("/slow");
        expect(res.status).toBe(504);
        expect(((await res.json()) as { title: string }).title).toBe("Gateway Timeout");
        expect(lines.map((l) => l.msg)).toEqual(["request failed", "request"]);
    });

    test("a rejected query is logged without the values it carried", async () => {
        const err = await prisma.profiles
            .create({ data: { name: "SECRETNAME", bogus: 1 } as never })
            .catch((e: unknown) => e);
        log.error("x", { err });
        expect(lines[0]?.err?.message).toContain("Argument");
        expect(JSON.stringify(lines)).not.toContain("SECRETNAME");
    });

    // The real app runs in its own process: in this one, every test file shares its rate limit, and
    // the Prisma client connects to whatever DATABASE_URL said at import.
    const requestRealApp = (path: string, env: Record<string, string> = {}) => {
        const run = Bun.spawnSync({
            cmd: [
                process.execPath,
                "-e",
                `const { app } = await import("./src/App.ts");
                 const res = await app.request(${JSON.stringify(path)});
                 console.log(JSON.stringify({ msg: "result", status: res.status, id: res.headers.get("x-request-id") }));
                 process.exit(0);`,
            ],
            cwd: `${import.meta.dir}/../..`,
            env: { ...process.env, ...env },
        });
        const logged = (run.stdout.toString() + run.stderr.toString())
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l) as Line);
        return { logged, result: logged.find((l) => l.msg === "result") };
    };

    test("the app logs a request with the id it returns, without the query string", () => {
        const { logged, result } = requestRealApp("/api/customers?search=01711000000");
        expect(result).toMatchObject({ status: 401 });
        expect(result?.["id"]).toBeTruthy();
        expect(logged.find((l) => l.msg === "request")).toMatchObject({
            level: "warn",
            request_id: result?.["id"],
            path: "/api/customers",
            status: 401,
        });
        expect(JSON.stringify(logged)).not.toContain("01711000000");
    });

    test("/health is 200 with a database and a logged 503 without one", () => {
        expect(requestRealApp("/health").result).toMatchObject({ status: 200 });
        const down = requestRealApp("/health", {
            DATABASE_URL: "postgresql://x:x@127.0.0.1:1/none",
        });
        expect(down.result).toMatchObject({ status: 503 });
        expect(down.logged.some((l) => l.msg === "request failed" && l.err)).toBe(true);
    });
});

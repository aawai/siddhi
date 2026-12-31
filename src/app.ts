import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export type Environment = {
    Variables: { requestId: string; errorCode?: string; operationId?: string };
};
export type AppOptions = {
    apiOnly?: boolean;
    root?: string;
    ready?: () => boolean | Promise<boolean>;
    log?: (record: Record<string, unknown>) => void;
};
export function problem(
    c: Context<Environment>,
    status: ContentfulStatusCode,
    code: string,
    message: string,
    details: Record<string, unknown> = {},
) {
    c.set("errorCode", code);
    return c.json(
        { error: { code, message, details, requestId: c.get("requestId") } },
        status,
    );
}

function pageRequest(request: Request) {
    if (request.method !== "GET" && request.method !== "HEAD") return false;
    const mode = request.headers.get("sec-fetch-mode");
    if (mode && mode !== "navigate") return false;
    const accept = request.headers.get("accept") ?? "";
    return accept.split(",").some((value) => {
        const [type, ...params] = value.trim().toLowerCase().split(";");
        return (
            type.trim() === "text/html" &&
            !params.some((p) => /^\s*q\s*=\s*0(?:\.0*)?\s*$/.test(p))
        );
    });
}

export function createApp(options: AppOptions = {}) {
    const app = new Hono<Environment>();
    const ready = options.ready ?? (() => true);
    const log = options.log ?? ((entry) => console.info(JSON.stringify(entry)));
    app.use("*", async (c, next) => {
        const started = performance.now();
        const requestId = crypto.randomUUID();
        c.set("requestId", requestId);
        c.header("X-Request-Id", requestId);
        await next();
        log({
            requestId,
            operationId: c.get("operationId"),
            method: c.req.method,
            status: c.res.status,
            durationMs: Math.round(performance.now() - started),
            errorCode: c.get("errorCode"),
        });
    });
    app.onError((_error, c) =>
        problem(c, 500, "INTERNAL_ERROR", "服务暂时不可用"),
    );
    app.notFound((c) => problem(c, 404, "NOT_FOUND", "未找到资源"));
    app.get("/api/health", (c) => c.json({ status: "ok" }));
    app.get("/api/ready", async (c) =>
        (await ready())
            ? c.json({ status: "ready" })
            : c.json({ status: "unavailable" }, 503),
    );
    app.use("/api/*", async (c, next) => {
        c.header("Cache-Control", "no-store");
        if (!(await ready()))
            return problem(c, 503, "NOT_READY", "服务暂未就绪");
        await next();
    });
    app.all("/api/*", (c) => c.notFound());
    if (!options.apiOnly) {
        const root =
            options.root ??
            fileURLToPath(new URL("../web/dist/", import.meta.url));
        const index = serveStatic({ root, path: "index.html" });
        app.get("*", serveStatic({ root }), async (c, next) => {
            if (!pageRequest(c.req.raw)) return c.notFound();
            let path: string;
            try {
                path = decodeURIComponent(c.req.path);
            } catch {
                return c.notFound();
            }
            if (/^\/(?:api|assets)(?:\/|$)/.test(path) || /\.[^/]+$/.test(path))
                return c.notFound();
            return index(c, next);
        });
    }
    return app;
}

import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import type { HttpBindings, Http2Bindings } from "@hono/node-server";
import { bodyLimit } from "hono/body-limit";
import { maxRequestBytes, tooLarge } from "../shared/http.ts";
import type { Database } from "./database/instance.ts";
import {
    listenerPolicy,
    checkRequest,
    type RequestPolicy,
} from "./identity/network.ts";
import { identityRoutes } from "./identity/routes.ts";
import { documentRoutes } from "./documents/routes.ts";
import { itemRoutes } from "./items/routes.ts";
import { attachmentRoutes } from "./attachments/routes.ts";
import { searchRoutes } from "./search/routes.ts";
import { planningRoutes } from "./planning/routes.ts";
import { handoffRoutes } from "./handoffs/routes.ts";
import { inboxRoutes } from "./inbox/routes.ts";
import { clauseRoutes } from "./clauses/routes.ts";
import { graphRoutes } from "./graph/routes.ts";
import { reviewRoutes } from "./reviews/routes.ts";
import { importRoutes } from "./imports/routes.ts";
import { exportRoutes } from "./exports/routes.ts";
import { gitRoutes } from "./git/routes.ts";
import { executionRoutes } from "./execution/routes.ts";
import { registerExternal } from "./external/routes.ts";
import { registerMessages, signalRoutes } from "./signals/routes.ts";
import { suggestionRoutes } from "./suggestions/routes.ts";
import { knowledgeRoutes } from "./knowledge/routes.ts";
import { branchRoutes } from "./git/branches.ts";
import { methodRoutes } from "./methods/routes.ts";
import { collaborationRoutes } from "./documents/live.ts";
import { delegationRoutes } from "./delegation/routes.ts";
import { hostedRoutes } from "./hosted/routes.ts";
import { approvalRoutes } from "./approvals/routes.ts";
import { modelRoutes } from "./models/routes.ts";
import { meteringRoutes } from "./metering/routes.ts";
import { backupRoutes } from "./backups/routes.ts";
import { diagnostics } from "./diagnostics/routes.ts";
import { Rejection } from "./write.ts";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export type Environment = {
    Bindings: HttpBindings | Http2Bindings;
    Variables: {
        requestId: string;
        errorCode?: string;
        operationId?: string;
        db: Database;
        policy: RequestPolicy;
        shuttingDown: AbortSignal;
    };
};
export type AppOptions = {
    apiOnly?: boolean;
    shuttingDown?: AbortSignal;
    database?: () => Database | undefined;
    hostname?: string;
    origin?: string;
    allowHttp?: boolean;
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
    const shuttingDown = options.shuttingDown ?? new AbortController().signal;
    const ready = options.ready ?? (() => true);
    const policy = listenerPolicy(
        options.hostname ?? "127.0.0.1",
        options.origin,
        options.allowHttp,
    );
    const log = options.log ?? ((entry) => console.info(JSON.stringify(entry)));
    app.use("*", async (c, next) => {
        const started = performance.now();
        const requestId = crypto.randomUUID();
        c.set("requestId", requestId);
        c.set("shuttingDown", shuttingDown);
        c.header("X-Request-Id", requestId);
        c.header("Referrer-Policy", "same-origin");
        c.header("X-Content-Type-Options", "nosniff");
        c.header("X-Frame-Options", "DENY");
        // An open event stream can become an idle keep-alive socket after
        // server.close(). Do not let reconnects keep that socket alive.
        if (shuttingDown.aborted) c.header("Connection", "close");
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
    app.onError((error, c) => {
        if (error instanceof Rejection)
            return problem(
                c,
                error.status,
                error.code,
                error.message,
                error.details,
            );
        return problem(c, 500, "INTERNAL_ERROR", "服务暂时不可用");
    });
    app.notFound((c) => problem(c, 404, "NOT_FOUND", "未找到资源"));
    app.get("/api/health", (c) => c.json({ status: "ok" }));
    app.get("/api/ready", async (c) =>
        (await ready())
            ? c.json({ status: "ready" })
            : c.json({ status: "unavailable" }, 503),
    );
    const diagnostic = diagnostics();
    app.use("/api/*", diagnostic.capture);
    app.use("/api/*", async (c, next) => {
        c.header("Cache-Control", "no-store");
        if (!(await ready()))
            return problem(c, 503, "NOT_READY", "服务暂未就绪");
        await next();
    });
    if (options.database) {
        const current = options.database;
        registerExternal(app, policy, current);
        registerMessages(app, policy, current);
        app.use("/api/v1/*", async (c, next) => {
            const db = current();
            if (!db || db.safeMode)
                return problem(c, 503, "NOT_READY", "服务暂未就绪");
            c.set("db", db);
            c.set("policy", checkRequest(c, policy));
            await next();
        });
        app.use(
            "/api/v1/*",
            bodyLimit({
                maxSize: maxRequestBytes,
                onError: (c) => {
                    // The transport can still be receiving the rejected body. Do not
                    // let a subsequent request race the adapter's bounded drain.
                    if (c.env.incoming.httpVersionMajor === 1)
                        c.header("Connection", "close");
                    return problem(c, 413, "TOO_LARGE", tooLarge);
                },
            }),
        );
        app.route("/api/v1", identityRoutes);
        app.route("/api/v1", documentRoutes);
        app.route("/api/v1", itemRoutes);
        app.route("/api/v1", attachmentRoutes);
        app.route("/api/v1", searchRoutes);
        app.route("/api/v1", planningRoutes);
        app.route("/api/v1", handoffRoutes);
        app.route("/api/v1", inboxRoutes);
        app.route("/api/v1", clauseRoutes);
        app.route("/api/v1", graphRoutes);
        app.route("/api/v1", reviewRoutes);
        app.route("/api/v1", importRoutes);
        app.route("/api/v1", exportRoutes);
        app.route("/api/v1", backupRoutes);
        app.route("/api/v1", diagnostic.routes);
        app.route("/api/v1", gitRoutes);
        app.route("/api/v1", executionRoutes);
        app.route("/api/v1", delegationRoutes);
        app.route("/api/v1", hostedRoutes);
        app.route("/api/v1", approvalRoutes);
        app.route("/api/v1", meteringRoutes);
        app.route("/api/v1", modelRoutes);
        app.route("/api/v1", signalRoutes);
        app.route("/api/v1", suggestionRoutes);
        app.route("/api/v1", knowledgeRoutes);
        app.route("/api/v1", branchRoutes);
        app.route("/api/v1", methodRoutes);
        app.route("/api/v1", collaborationRoutes);
    }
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

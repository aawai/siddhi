import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { lease, nodePoll } from "../../shared/execution.ts";
import { maxRequestBytes, tooLarge } from "../../shared/http.ts";
import { id } from "../../shared/identity.ts";
import { input, pathId, type RequestContext } from "../api.ts";
import { problem, type Environment } from "../app.ts";
import type { Database } from "../database/instance.ts";
import { pollNode, readRunStatus } from "../execution/service.ts";
import { runPatchPayload, storeRunPatch } from "../git/run-patch.ts";
import type { Policy } from "../identity/network.ts";
import { notFound, Rejection } from "../write.ts";
import { checkTransport, validated, withExecutor } from "./access.ts";
import { fileRoutes } from "./files.ts";
import { calls, jsonBody, mcp, schemas } from "./mcp.ts";

const patch = z.strictObject({
    lease,
    operationId: id,
    payload: runPatchPayload,
});
const routes = new Hono<Environment>();

function body<T>(c: RequestContext, schema: z.ZodType<T>) {
    return validated(c, () => input(c, schema));
}
routes.get("/schemas", async (c) => {
    return c.json(await withExecutor(c, async () => schemas));
});
routes.get("/actions", async (c) =>
    c.json(
        await withExecutor(c, (client, principal) =>
            calls.list_actions(client, principal, c.req.query()),
        ),
    ),
);
routes.get("/runs/:id/status", async (c) =>
    c.json(
        await withExecutor(c, (client, p) =>
            readRunStatus(client, p, pathId(c)),
        ),
    ),
);
routes.get("/runs/:id", async (c) =>
    c.json(
        await withExecutor(c, (client, principal) => {
            const params = new URL(c.req.url).searchParams;
            const after = params.get("after");
            if (
                params.size &&
                (params.size !== 1 || after === null || !/^\d+$/.test(after))
            )
                throw new Rejection(400, "INVALID_INPUT", "增量序号无效");
            return calls.get_run(client, principal, {
                runId: pathId(c),
                after: after === null ? undefined : Number(after),
            });
        }),
    ),
);
routes.get("/receipts/:kind/:id", async (c) =>
    c.json(
        await withExecutor(c, (client, principal) => {
            const kind = c.req.param("kind");
            if (kind !== "events" && kind !== "operations") notFound();
            return calls.get_receipt(
                client,
                principal,
                kind === "events"
                    ? { eventId: pathId(c) }
                    : { operationId: pathId(c) },
            );
        }),
    ),
);
for (const [path, call] of [
    ["/claim", calls.claim_action],
    ["/events", calls.send_event],
    ["/cancel", calls.cancel_run],
] as const) {
    routes.post(path, async (c) => {
        const { value } = await body(c, jsonBody);
        const result = await withExecutor(
            c,
            async (client, principal) => await call(client, principal, value),
        );
        return c.json(result);
    });
}
routes.post("/poll", async (c) => {
    const data = await body(c, nodePoll);
    return c.json(
        await withExecutor(c, (client, principal) =>
            pollNode(client, principal, data),
        ),
    );
});
routes.post("/patch", async (c) => {
    const data = await body(c, patch);
    // Git inspection must happen outside the authentication transaction. The
    // patch service reauthorizes the full lease before and after inspection.
    const principal = await withExecutor(c, async (_, identity) => identity);
    return c.json(
        await storeRunPatch(
            c.get("db").pool,
            principal,
            data.lease,
            data.operationId,
            data.payload,
        ),
    );
});
routes.post("/mcp", mcp);
routes.get("/mcp", async (c) => {
    return withExecutor(c, async () => {
        c.header("Allow", "POST");
        return c.body(null, 405);
    });
});
routes.route("/", fileRoutes);
routes.all("*", async (c) => withExecutor(c, async () => notFound()));

export function registerExternal(
    app: Hono<Environment>,
    policy: Policy,
    current: () => Database | undefined,
): void {
    const base = "/api/execution/v1";
    app.use(base + "/*", async (c, next) => {
        const db = current();
        if (!db || db.safeMode)
            return problem(c, 503, "NOT_READY", "服务暂未就绪");
        checkTransport(c, policy);
        c.set("db", db);
        await next();
    });
    app.use(
        base + "/*",
        bodyLimit({
            maxSize: maxRequestBytes,
            onError: (c) => {
                if (c.env.incoming.httpVersionMajor === 1)
                    c.header("Connection", "close");
                return withExecutor(c, async () =>
                    problem(c, 413, "TOO_LARGE", tooLarge),
                );
            },
        }),
    );
    app.route(base, routes);
}

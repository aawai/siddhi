import { Hono } from "hono";
import { signalCommand, signalQuery } from "../../shared/signals.ts";
import { authorized, input, pathId } from "../api.ts";
import { problem, type Environment } from "../app.ts";
import type { Database } from "../database/instance.ts";
import { checkTransport } from "../external/access.ts";
import type { Policy } from "../identity/network.ts";
import { Rejection, transaction } from "../write.ts";
import { changeChannel } from "./channels.ts";
import { denied, receive } from "./feed.ts";
import { risksFor } from "./risks.ts";

export const signalRoutes = new Hono<Environment>();
const path = "/workspaces/:id/signals";
signalRoutes.get(path, async (c) => {
    const query = signalQuery.safeParse(c.req.query());
    if (!query.success)
        throw new Rejection(400, "INVALID_INPUT", "风险筛选条件无效");
    return c.json(
        await authorized(c, (client, actor) =>
            risksFor(client, pathId(c), actor.id, query.data),
        ),
    );
});
signalRoutes.post(path, async (c) => {
    const command = await input(c, signalCommand);
    if (command.action === "issue" && c.get("policy").insecure)
        throw new Rejection(
            403,
            "SECURE_TRANSPORT_REQUIRED",
            "请通过本机或 HTTPS 开通消息连接。",
        );
    return c.json(
        await authorized(c, (client, actor) =>
            changeChannel(client, pathId(c), actor.id, command),
        ),
    );
});

export function registerMessages(
    app: Hono<Environment>,
    policy: Policy,
    current: () => Database | undefined,
): void {
    const base = "/api/messages/v1";
    app.use(base + "/*", async (c, next) => {
        const db = current();
        if (!db || db.safeMode)
            return problem(c, 503, "NOT_READY", "服务暂未就绪");
        try {
            checkTransport(c, policy);
        } catch (error) {
            if (error instanceof Rejection) denied();
            throw error;
        }
        if (c.req.method !== "GET" || new URL(c.req.url).search) denied();
        c.set("db", db);
        await next();
    });
    app.get(base + "/feed", async (c) => {
        const token = c.req.header("Authorization")!.slice(-43);
        const cursor = c.req.header("X-Message-Cursor");
        try {
            return c.json(
                await transaction(c.get("db").pool, (client) =>
                    receive(client, token, cursor),
                ),
            );
        } catch (error) {
            if (error instanceof Rejection) denied();
            throw error;
        }
    });
    app.all(base + "/*", () => denied());
}

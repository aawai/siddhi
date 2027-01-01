import { Hono } from "hono";
import { accountQuery } from "../../shared/accounts.ts";
import { budgetChange, resolution } from "../../shared/metering.ts";
import { authorized, input, pathId } from "../api.ts";
import type { Environment } from "../app.ts";
import { Rejection } from "../write.ts";
import { changeBudget } from "./budgets.ts";
import { readAccount, resolveOrder } from "./orders.ts";

const prefix = "/workspaces/:id/metering";
export const meteringRoutes = new Hono<Environment>();
meteringRoutes.get(prefix, async (c) => {
    const q = accountQuery.safeParse(c.req.query());
    if (!q.success)
        throw new Rejection(400, "INVALID_INPUT", "请输入完整的项目或操作编号");
    return c.json(
        await authorized(c, (client, actor) =>
            readAccount(
                client,
                c.get("db"),
                actor.id,
                pathId(c),
                q.data.projectId ?? null,
                q.data.operationId,
            ),
        ),
    );
});
meteringRoutes.post(prefix + "/budgets", async (c) => {
    const data = await input(c, budgetChange);
    return c.json(
        await authorized(c, (client, actor) =>
            changeBudget(client, c.get("db"), actor.id, pathId(c), data),
        ),
    );
});
meteringRoutes.post(prefix + "/resolutions", async (c) => {
    const data = await input(c, resolution);
    return c.json(
        await authorized(c, (client, actor) =>
            resolveOrder(client, c.get("db"), actor.id, pathId(c), data),
        ),
    );
});

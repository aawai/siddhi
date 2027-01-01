import { Hono } from "hono";
import { approvalRequest } from "../../shared/approvals.ts";
import { approvalDecision } from "../../shared/metering.ts";
import { authorized, input, pathId } from "../api.ts";
import type { Environment } from "../app.ts";
import { forbidden } from "../write.ts";
import { listApprovals } from "./list.ts";
import { decideApproval, requestAsOwner } from "./service.ts";

export const approvalRoutes = new Hono<Environment>();
const path = "/items/:id/approvals";
approvalRoutes.use(path, async (c, next) => {
    if (c.req.header("Authorization") !== undefined) forbidden();
    await next();
});
approvalRoutes.get(path, async (c) =>
    c.json(
        await authorized(c, (client, actor) =>
            listApprovals(client, actor.id, pathId(c)),
        ),
    ),
);
approvalRoutes.post(path, async (c) => {
    const data = await input(c, approvalRequest);
    return c.json(
        await authorized(c, (client, actor) =>
            requestAsOwner(client, actor.id, pathId(c), data),
        ),
    );
});
approvalRoutes.post(path + "/decisions", async (c) => {
    if (c.req.header("Authorization") !== undefined) forbidden();
    const data = await input(c, approvalDecision);
    return c.json(
        await authorized(c, (client, actor) =>
            decideApproval(client, actor.id, pathId(c), data),
        ),
    );
});

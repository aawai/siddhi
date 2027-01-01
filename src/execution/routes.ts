import { Hono } from "hono";
import { operation } from "../../shared/documents.ts";
import {
    actionPlan,
    adoptResult,
    executorGrant,
    registerCapability,
    runCommand,
} from "../../shared/execution.ts";
import { authorized, input, pathId } from "../api.ts";
import type { Environment } from "../app.ts";
import { studioRequest } from "../../shared/studio.ts";
import {
    checkStudioDispatch,
    planAction,
    quoteStudio,
    recheckAction,
} from "./actions.ts";
import { adopt, control, disable, overview } from "./control.ts";
import { directory, issue, register } from "./identity.ts";

export const executionRoutes = new Hono<Environment>();
const workspace = "/workspaces/:id/execution";
const item = "/items/:id/execution";
executionRoutes.get(workspace, async (c) =>
    c.json(
        await authorized(c, (client, actor) =>
            directory(client, actor.id, pathId(c)),
        ),
    ),
);
executionRoutes.post(workspace + "/capabilities", async (c) => {
    const data = await input(c, registerCapability);
    return c.json(
        await authorized(c, (client, actor) =>
            register(client, actor.id, pathId(c), data),
        ),
    );
});
executionRoutes.post(workspace + "/nodes", async (c) => {
    const data = await input(c, executorGrant);
    c.header("Cache-Control", "no-store");
    return c.json(
        await authorized(c, (client, actor) =>
            issue(client, actor.id, pathId(c), data),
        ),
    );
});
for (const kind of ["nodes", "capabilities"] as const) {
    executionRoutes.post(
        `${workspace}/${kind}/:targetId/disable`,
        async (c) => {
            const { operationId } = await input(c, operation);
            return c.json(
                await authorized(c, (client, actor) =>
                    disable(
                        client,
                        actor.id,
                        pathId(c),
                        kind,
                        pathId(c, "targetId"),
                        operationId,
                    ),
                ),
            );
        },
    );
}
executionRoutes.get(item, async (c) =>
    c.json(
        await authorized(c, (client, actor) =>
            overview(client, actor.id, pathId(c)),
        ),
    ),
);
executionRoutes.post(item + "/studio/check", async (c) => {
    const { operationId } = await input(c, operation);
    c.header("Cache-Control", "no-store");
    return c.json(
        await authorized(c, (client, actor) =>
            checkStudioDispatch(client, actor.id, pathId(c), operationId),
        ),
    );
});
executionRoutes.post(item + "/studio/quote", async (c) => {
    const request = await input(c, studioRequest);
    c.header("Cache-Control", "no-store");
    return c.json(
        await authorized(c, (client, actor) =>
            quoteStudio(client, actor.id, pathId(c), request),
        ),
    );
});
executionRoutes.post(item + "/actions", async (c) => {
    const data = await input(c, actionPlan);
    return c.json(
        await authorized(c, (client, actor) =>
            planAction(client, actor.id, pathId(c), data),
        ),
    );
});
executionRoutes.post(item + "/actions/:actionId/recheck", async (c) => {
    const { operationId } = await input(c, operation);
    return c.json(
        await authorized(c, (client, actor) =>
            recheckAction(
                client,
                actor.id,
                pathId(c),
                pathId(c, "actionId"),
                operationId,
            ),
        ),
    );
});
executionRoutes.post(item + "/runs/:runId/commands", async (c) => {
    const data = await input(c, runCommand);
    return c.json(
        await authorized(c, (client, actor) =>
            control(client, actor.id, pathId(c), pathId(c, "runId"), data),
        ),
    );
});
executionRoutes.post(item + "/runs/:runId/adopt", async (c) => {
    const data = await input(c, adoptResult);
    return c.json(
        await authorized(c, (client, actor) =>
            adopt(client, actor.id, pathId(c), pathId(c, "runId"), data),
        ),
    );
});

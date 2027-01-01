import { Hono } from "hono";
import {
    approveMethod,
    methodDirectory,
    proposeMethod,
    reviewMethod,
    replacementRequest,
} from "../../shared/methods.ts";
import { authorized, input, pathId } from "../api.ts";
import type { Environment } from "../app.ts";
import { methods, replacements } from "./directory.ts";
import { approve, propose, review } from "./service.ts";

export const methodRoutes = new Hono<Environment>();
const path = "/items/:id/execution/methods";
methodRoutes.get(path, async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(
        methodDirectory.parse(
            await authorized(c, (client, actor) =>
                methods(client, actor.id, pathId(c)),
            ),
        ),
    );
});
methodRoutes.post(path + "/replacements", async (c) => {
    const { runId, revision } = await input(c, replacementRequest);
    c.header("Cache-Control", "no-store");
    return c.json(
        methodDirectory.parse(
            await authorized(c, (client, actor) =>
                replacements(client, actor.id, pathId(c), runId, revision),
            ),
        ),
    );
});
methodRoutes.post(path, async (c) => {
    const data = await input(c, proposeMethod);
    return c.json(
        await authorized(c, (client, actor) =>
            propose(client, actor.id, pathId(c), data),
        ),
    );
});
methodRoutes.post(path + "/approve", async (c) => {
    const data = await input(c, approveMethod);
    return c.json(
        await authorized(c, (client, actor) =>
            approve(client, actor.id, pathId(c), data),
        ),
    );
});
methodRoutes.post(path + "/feedback", async (c) => {
    const data = await input(c, reviewMethod);
    return c.json(
        await authorized(c, (client, actor) =>
            review(client, actor.id, pathId(c), data),
        ),
    );
});

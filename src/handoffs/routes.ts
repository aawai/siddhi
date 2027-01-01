import { Hono } from "hono";
import { operation } from "../../shared/documents.ts";
import {
    addOwner,
    transferAnswer,
    transferProject,
} from "../../shared/handoffs.ts";
import { handoffRequest } from "../../shared/team.ts";
import { authorized, input, pathId } from "../api.ts";
import type { Environment } from "../app.ts";
import { duties, reassignAnswer } from "./answers.ts";
import { handoff, itemHandoffs } from "./items.ts";
import { membership } from "./membership.ts";

export const handoffRoutes = new Hono<Environment>();
handoffRoutes.get("/items/:id/handoffs", async (c) =>
    c.json(
        await authorized(c, (client, actor) =>
            itemHandoffs(client, actor.id, pathId(c)),
        ),
    ),
);
for (const [route, role] of [
    ["handoffs", "assignee"],
    ["transfer-owner", "owner"],
] as const) {
    handoffRoutes.post(`/items/:id/${route}`, async (c) => {
        const data = await input(c, handoffRequest);
        return c.json(
            await authorized(c, (client, actor) =>
                handoff(client, actor.id, pathId(c), data, role),
            ),
        );
    });
}
handoffRoutes.get("/items/:id/answer-duties", async (c) =>
    c.json(
        await authorized(c, (client, actor) =>
            duties(client, actor.id, pathId(c)),
        ),
    ),
);
handoffRoutes.post("/items/:id/transfer-answer", async (c) => {
    const data = await input(c, transferAnswer);
    return c.json(
        await authorized(c, (client, actor) =>
            reassignAnswer(client, actor.id, pathId(c), data),
        ),
    );
});
handoffRoutes.post("/workspaces/:id/owners", async (c) => {
    const data = await input(c, addOwner);
    return c.json(
        await authorized(c, (client, actor) =>
            membership(client, actor.id, pathId(c), {
                command: "identity.addOwner",
                ...data,
            }),
        ),
    );
});
handoffRoutes.post("/workspaces/:id/transfer-project", async (c) => {
    const data = await input(c, transferProject);
    return c.json(
        await authorized(c, (client, actor) =>
            membership(client, actor.id, pathId(c), {
                command: "identity.transferProject",
                ...data,
            }),
        ),
    );
});
handoffRoutes.post("/workspaces/:id/leave", async (c) => {
    const data = await input(c, operation);
    return c.json(
        await authorized(c, (client, actor) =>
            membership(client, actor.id, pathId(c), {
                command: "identity.leaveTeam",
                ...data,
            }),
        ),
    );
});

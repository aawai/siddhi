import { Hono } from "hono";
import {
    archiveProject,
    createMilestone,
    followItem,
    planChange,
    queueQuery,
} from "../../shared/planning.ts";
import type { Environment } from "../app.ts";
import { authorized, input, pathId } from "../api.ts";
import { Rejection } from "../write.ts";
import { addMilestone, changeItem, projects, setArchive } from "./mutations.ts";
import { milestones, queue } from "./query.ts";

export const planningRoutes = new Hono<Environment>();
planningRoutes.get("/workspaces/:id/queue", async (c) => {
    const query = queueQuery.safeParse(c.req.query());
    if (!query.success)
        throw new Rejection(400, "INVALID_INPUT", "请检查筛选条件和日期范围");
    return c.json(
        await authorized(c, (client, actor) =>
            queue(client, pathId(c), actor.id, query.data),
        ),
    );
});
planningRoutes.get("/workspaces/:id/milestones", async (c) =>
    c.json(
        await authorized(c, (client, actor) =>
            milestones(client, pathId(c), actor.id),
        ),
    ),
);
planningRoutes.post("/workspaces/:id/milestones", async (c) => {
    const data = await input(c, createMilestone);
    return c.json(
        await authorized(c, (client, actor) =>
            addMilestone(client, pathId(c), actor.id, data),
        ),
    );
});
planningRoutes.post("/items/:id/planning", async (c) => {
    const data = await input(c, planChange);
    return c.json(
        await authorized(c, (client, actor) =>
            changeItem(client, pathId(c), actor.id, data),
        ),
    );
});
planningRoutes.post("/items/:id/follow", async (c) => {
    const data = await input(c, followItem);
    return c.json(
        await authorized(c, (client, actor) =>
            changeItem(client, pathId(c), actor.id, data),
        ),
    );
});
planningRoutes.get("/workspaces/:id/project-archive", async (c) =>
    c.json(
        await authorized(c, (client, actor) =>
            projects(client, pathId(c), actor.id),
        ),
    ),
);
planningRoutes.post("/projects/:id/archive", async (c) => {
    const data = await input(c, archiveProject);
    return c.json(
        await authorized(c, (client, actor) =>
            setArchive(client, pathId(c), actor.id, data),
        ),
    );
});

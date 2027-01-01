import { Hono } from "hono";
import type { PoolClient } from "pg";
import type { z } from "zod";
import {
    alternative,
    choice,
    comment,
    decompose,
    edge,
    graph,
    unlink,
    type GraphWrite,
} from "../../shared/graph.ts";
import { authorized, input, pathId } from "../api.ts";
import type { Environment } from "../app.ts";
import { authorizeItem, getItem, type Item } from "../items/store.ts";
import {
    applyOnce,
    forbidden,
    invalid,
    notFound,
    Rejection,
} from "../write.ts";
import {
    connect,
    listEdges,
    listTargets,
    serializeGraph,
    split,
} from "./edges.ts";
import { addComment, listComments } from "./comments.ts";

export const graphRoutes = new Hono<Environment>();
graphRoutes.get("/items/:id/graph", async (c) =>
    c.json(
        await authorized(c, async (client, actor) => {
            const item = await getItem(client, actor.id, pathId(c));
            const edges = await listEdges(client, item, actor.id);
            const alternatives = await client.query(
                `select id,title,body,author_id as "authorId",to_json(created_at) as "createdAt" from alternatives where item_id=$1 order by id`,
                [item.id],
            );
            const choices = await client.query(
                `select alternative_id as "alternativeId",item_revision as revision,decider_id as "deciderId",reason,to_json(created_at) as "createdAt" from choices where item_id=$1 order by item_revision desc`,
                [item.id],
            );
            return graph.parse({
                edges,
                alternatives: alternatives.rows,
                choices: choices.rows,
            });
        }),
    ),
);
graphRoutes.get("/items/:id/graph/targets", async (c) =>
    c.json(
        await authorized(c, async (client, actor) => {
            const item = await getItem(client, actor.id, pathId(c));
            if (item.ownerId !== actor.id) forbidden();
            return listTargets(
                client,
                item,
                actor.id,
                c.req.query("q")?.trim() ?? "",
            );
        }),
    ),
);
graphRoutes.get("/items/:id/comments", async (c) =>
    c.json(
        await authorized(c, async (client, actor) =>
            listComments(
                client,
                await getItem(client, actor.id, pathId(c)),
                actor.id,
            ),
        ),
    ),
);

function route<K extends keyof GraphWrite>(
    suffix: string,
    name: K,
    schema: z.ZodType<GraphWrite[K]>,
    execute: (
        client: PoolClient,
        item: Item,
        actorId: string,
        command: GraphWrite[K],
    ) => Promise<Record<string, unknown>>,
) {
    graphRoutes.post("/items/:id/" + suffix, async (c) => {
        const data = await input(c, schema);
        const id = pathId(c);
        return c.json(
            await authorized(c, async (client, { id: actorId }) => {
                if (
                    name === "edge" ||
                    name === "unlink" ||
                    name === "decompose"
                ) {
                    const scope = await getItem(client, actorId, id);
                    if (scope.ownerId !== actorId) forbidden();
                    await serializeGraph(client, scope.workspaceId);
                }
                const item = await getItem(client, actorId, id, true);
                const { workspaceId } = item;
                if (
                    name !== "alternative" &&
                    name !== "comment" &&
                    item.ownerId !== actorId
                )
                    forbidden();
                return applyOnce(
                    client,
                    {
                        actorId,
                        workspaceId,
                        operationId: data.operationId,
                        command: "item." + name,
                    },
                    { id, ...data },
                    (resource) =>
                        authorizeItem(client, actorId, resource, true),
                    async () => {
                        if (data.revision !== item.revision)
                            throw new Rejection(
                                409,
                                "ITEM_STALE",
                                "事项已有更新，请检查更新并核对后重试",
                                { revision: item.revision },
                            );
                        if (
                            name !== "comment" &&
                            item.status !== "pending" &&
                            item.status !== "working"
                        )
                            invalid("请在待处理或进行中的事项内调整方案与分工");
                        const details = await execute(
                            client,
                            item,
                            actorId,
                            data,
                        );
                        await client.query(
                            "update items set revision=revision+1,updated_at=clock_timestamp() where id=$1",
                            [id],
                        );
                        return { id, revision: item.revision + 1, details };
                    },
                );
            }),
        );
    });
}
route("edges", "edge", edge, connect);
route("unlink", "unlink", unlink, connect);
route("decompose", "decompose", decompose, split);
route("comments", "comment", comment, addComment);
route(
    "alternatives",
    "alternative",
    alternative,
    async (client, item, actorId, { title, body }) => {
        const { rows } = await client.query<{ id: string }>(
            "insert into alternatives(workspace_id,item_id,author_id,title,body) values($1,$2,$3,$4,$5) returning id",
            [item.workspaceId, item.id, actorId, title, body],
        );
        return { alternativeId: rows[0].id };
    },
);
route(
    "choices",
    "choose",
    choice,
    async (client, item, actorId, { alternativeId, reason }) => {
        const result = await client.query(
            `insert into choices(workspace_id,item_id,item_revision,alternative_id,decider_id,reason)
        select workspace_id,item_id,$3,id,$4,$5 from alternatives where item_id=$1 and id=$2`,
            [item.id, alternativeId, item.revision + 1, actorId, reason],
        );
        if (!result.rowCount) notFound();
        return { alternativeId };
    },
);

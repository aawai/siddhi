import { Hono } from "hono";
import { createItem, itemCommand } from "../../shared/items.ts";
import { authorized, input, pathId } from "../api.ts";
import type { Environment } from "../app.ts";
import { authorizeDocument } from "../documents/anchors.ts";
import { notFound, replay } from "../write.ts";
import { commandItem } from "./commands.ts";
import { authorizeInstance } from "../knowledge/instances.ts";
import { authorizeItem, create, detail, listItems } from "./store.ts";

export const itemRoutes = new Hono<Environment>();
itemRoutes.get("/workspaces/:id/items", async (c) =>
    c.json(
        await authorized(c, (client, actor) =>
            listItems(client, actor.id, pathId(c)),
        ),
    ),
);
itemRoutes.get("/items/:id", async (c) =>
    c.json(
        await authorized(c, (client, actor) =>
            detail(client, actor.id, pathId(c)),
        ),
    ),
);
itemRoutes.post("/items", async (c) => {
    const data = await input(c, createItem);
    return c.json(
        await authorized(c, (client, actor) => create(client, actor.id, data)),
    );
});
itemRoutes.post("/items/:id/commands", async (c) => {
    const data = await input(c, itemCommand);
    return c.json(
        await authorized(c, (client, actor) =>
            commandItem(client, actor.id, pathId(c), data),
        ),
    );
});
const itemCommands = new Set([
    "item.create",
    "item.plan",
    "item.comment",
    "item.review",
    "item.edge",
    "item.unlink",
    "item.decompose",
    "item.alternative",
    "item.choose",
    "item.handoff",
    "item.transferOwner",
    "item.transferAnswer",
    ...itemCommand.options.map((c) => "item." + c.shape.type.value),
]);
itemRoutes.get("/workspaces/:id/receipts/:command/:operationId", async (c) => {
    const command = c.req.param("command");
    const workspaceId = pathId(c),
        operationId = pathId(c, "operationId");
    const authorize =
        command === "document.create" || command === "document.save"
            ? authorizeDocument
            : itemCommands.has(command)
              ? authorizeItem
              : notFound();
    c.set("operationId", operationId);
    return c.json(
        await authorized(c, async (client, actor) => {
            return (
                (await replay(
                    client,
                    { actorId: actor.id, workspaceId, command, operationId },
                    async (id) => {
                        await authorize(client, actor.id, id);
                        if (command === "item.propose")
                            await authorizeInstance(
                                client,
                                actor.id,
                                id,
                                operationId,
                            );
                    },
                )) ?? notFound()
            );
        }),
    );
});

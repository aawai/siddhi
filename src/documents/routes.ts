import { Hono } from "hono";
import { createDocument, saveDocument } from "../../shared/documents.ts";
import { id as uuid } from "../../shared/identity.ts";
import { documentCommand } from "../../shared/reconciliation.ts";
import { authorized, input, pathId, requireExpectedSession } from "../api.ts";
import { draftKey } from "./draft-key.ts";
import { checkDocument } from "./reconciliation.ts";
import type { Environment } from "../app.ts";
import { notFound, Rejection } from "../write.ts";
import { validBody } from "./body.ts";
import * as store from "./store.ts";

const create = createDocument.refine(validBody);
const save = saveDocument.refine(validBody);
export const documentRoutes = new Hono<Environment>();

documentRoutes.get("/workspaces/:id/draft-key", async (c) => {
    requireExpectedSession(c);
    return draftKey(c);
});

documentRoutes.post(
    "/workspaces/:id/receipts/:command/:operationId/check",
    async (c) => {
        const workspaceId = pathId(c),
            operationId = pathId(c, "operationId");
        const parsed = documentCommand.safeParse(c.req.param("command"));
        if (!parsed.success) return notFound();
        const command = parsed.data;
        const targets = c.req.queries("target");
        const invalid = new Rejection(
            400,
            "INVALID_INPUT",
            "核对目标与原操作不符",
        );
        if (!targets || targets.length !== 1) throw invalid;
        const target =
            targets[0] === "workspace" && command === "document.create"
                ? null
                : uuid.safeParse(targets[0]).data;
        if (target === undefined) throw invalid;
        let snapshot: object | null = null;
        if (command === "document.create") {
            const data = await input(c, create.nullable());
            if (
                data &&
                (data.operationId !== operationId ||
                    data.workspaceId !== workspaceId ||
                    data.projectId !== target)
            )
                throw invalid;
            snapshot = data;
        } else {
            const data = await input(c, save.nullable());
            if (data && data.operationId !== operationId) throw invalid;
            if (data) snapshot = { id: target, ...data };
        }
        c.set("operationId", operationId);
        return c.json(
            await authorized(c, (client, actor) =>
                checkDocument(
                    client,
                    { actorId: actor.id, workspaceId, command, operationId },
                    target,
                    snapshot,
                ),
            ),
        );
    },
);

documentRoutes.post("/documents", async (c) => {
    const data = await input(c, create);
    return c.json(
        await authorized(c, (client, actor) =>
            store.create(
                client,
                actor.id,
                data,
                c.req.header("X-Document-Retry"),
            ),
        ),
    );
});

documentRoutes.post("/documents/:id", async (c) => {
    const id = pathId(c);
    const data = await input(c, save);
    return c.json(
        await authorized(c, (client, actor) =>
            store.save(
                client,
                actor.id,
                id,
                data,
                c.req.header("X-Document-Retry"),
            ),
        ),
    );
});

documentRoutes.get("/documents/:id", async (c) => {
    const id = pathId(c);
    const values = c.req.queries("revision");
    if (values && (values.length !== 1 || !/^[1-9]\d*$/.test(values[0])))
        throw new Rejection(400, "INVALID_INPUT", "修订号必须是正整数");
    const revision = values ? Number(values[0]) : undefined;
    return c.json(
        await authorized(c, (client, actor) =>
            store.detail(client, actor.id, id, revision),
        ),
    );
});

documentRoutes.get("/workspaces/:id/documents", async (c) => {
    const workspaceId = pathId(c);
    return c.json(
        await authorized(c, (client, actor) =>
            store.list(client, actor.id, workspaceId),
        ),
    );
});

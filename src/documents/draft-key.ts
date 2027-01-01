import { createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { id } from "../../shared/identity.ts";
import type { Database } from "../database/instance.ts";
import { errorCode, readPrivate, writePrivate } from "../database/storage.ts";
import { projectAccess, workspaceAccess } from "../identity/access.ts";
import { notFound, Rejection } from "../write.ts";
import {
    authorized,
    pathId,
    sessionEpoch,
    type RequestContext,
} from "../api.ts";
import { openDocument } from "./head.ts";

// This is not a user credential. It is a per-installation local secret, never
// included in database backups. A restore invalidates all prior draft scopes.
const roots = new WeakMap<Database, Promise<Buffer>>();
async function createOrLoad(root: string) {
    const path = join(root, ".drafts.key");
    try {
        const saved = await readPrivate(path);
        if (!/^[a-f0-9]{64}$/.test(saved))
            throw new Error("INVALID_DRAFT_SECRET");
        return Buffer.from(saved, "hex");
    } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error;
        const secret = randomBytes(32);
        await writePrivate(path, secret.toString("hex"));
        return secret;
    }
}
function secret(db: Database) {
    let current = roots.get(db);
    if (!current) {
        current = createOrLoad(db.root).catch((error) => {
            roots.delete(db);
            throw error;
        });
        roots.set(db, current);
    }
    return current;
}
const query = z.strictObject({
    project: z.union([id, z.literal("workspace")]),
    document: z.union([id, z.literal("new")]),
});
export async function draftKey(c: RequestContext) {
    const space = pathId(c);
    const args = query.safeParse(c.req.query());
    if (
        !args.success ||
        c.req.queries("project")?.length !== 1 ||
        c.req.queries("document")?.length !== 1
    )
        throw new Rejection(400, "INVALID_INPUT", "请核对草稿的保存位置");
    const { project, document } = args.data;
    const target = project === "workspace" ? null : project;
    return c.json(
        await authorized(c, async (client, actor) => {
            if (document !== "new") {
                const resource = await openDocument(client, actor.id, document);
                if (
                    resource.workspaceId !== space ||
                    resource.projectId !== target
                )
                    notFound();
            } else if (target) {
                if (
                    (await projectAccess(client, target, actor.id))
                        .workspaceId !== space
                )
                    notFound();
            } else await workspaceAccess(client, space, actor.id);
            const scope = JSON.stringify([
                "siddhi.draft.v1",
                sessionEpoch(c),
                actor.id,
                space,
                target,
                document,
            ]);
            return {
                key: createHmac("sha256", await secret(c.get("db")))
                    .update(scope)
                    .digest("hex"),
            };
        }),
    );
}

import { setTimeout as sleep } from "node:timers/promises";
import { Hono } from "hono";
import { documentSignal, watchDocument } from "../../shared/collaboration.ts";
import { authorized, pathId, requireExpectedSession } from "../api.ts";
import type { Environment } from "../app.ts";
import { Rejection } from "../write.ts";
import { openDocument } from "./head.ts";

export const collaborationRoutes = new Hono<Environment>();
collaborationRoutes.get("/documents/:id/live", async (c) => {
    requireExpectedSession(c);
    const id = pathId(c);
    const query = watchDocument.safeParse(c.req.query());
    if (!query.success || c.req.queries("revision")?.length !== 1)
        throw new Rejection(400, "INVALID_INPUT", "请重新打开文档");
    const signal = AbortSignal.any([c.req.raw.signal, c.get("shuttingDown")]);
    // Reply before the ordinary API deadline. Each sample opens a new short
    // read transaction, so neither sessions nor grants are cached across waits.
    for (let remaining = 16; ; remaining--) {
        if (signal.aborted) return c.body(null, 204);
        const revision = await authorized(
            c,
            async (client, actor) =>
                (await openDocument(client, actor.id, id)).revision,
        );
        if (revision !== query.data.revision || !remaining) {
            c.header("Cache-Control", "no-store");
            return c.json(documentSignal.parse({ revision }));
        }
        try {
            await sleep(500, undefined, { signal });
        } catch (error) {
            if (!signal.aborted) throw error;
            return c.body(null, 204);
        }
    }
});

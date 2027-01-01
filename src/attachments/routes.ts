import { Hono } from "hono";
import { z } from "zod";
import { attachmentStart } from "../../shared/attachments.ts";
import type { Environment } from "../app.ts";
import { authorized, input, pathId } from "../api.ts";
import { cleanupUpload, readChunk, streamAttachment } from "./transport.ts";
import { setQuota, usage } from "./quota.ts";
import {
    begin,
    cancel,
    complete,
    listFiles,
    metadata,
    receive,
} from "./store.ts";

export const attachmentRoutes = new Hono<Environment>();
attachmentRoutes.post("/attachments", async (c) => {
    const data = await input(c, attachmentStart);
    return c.json(
        await authorized(c, (client, actor) => begin(client, actor.id, data)),
    );
});
attachmentRoutes.get("/attachments/:id", async (c) =>
    c.json(
        await authorized(c, (client, actor) =>
            metadata(client, actor.id, pathId(c)),
        ),
    ),
);
for (const name of ["documents", "items"] as const) {
    attachmentRoutes.get("/" + name + "/:id/attachments", async (c) => {
        const target =
            name === "items"
                ? { itemId: pathId(c) }
                : { documentId: pathId(c) };
        const files = await authorized(c, (client, actor) =>
            listFiles(client, actor.id, target),
        );
        return c.json({ files });
    });
}
attachmentRoutes.post("/attachments/:id/chunks", async (c) => {
    const { offset, bytes } = await readChunk(c);
    const result = await authorized(c, (client, actor) =>
        receive(c.get("db"), client, actor.id, pathId(c), offset, bytes),
    );
    return c.json(result);
});
for (const action of ["complete", "cancel"] as const) {
    attachmentRoutes.post("/attachments/:id/" + action, async (c) => {
        const id = pathId(c);
        const db = c.get("db");
        const result =
            action === "complete"
                ? await complete(db, id, (work) =>
                      authorized(c, (client, actor) => work(client, actor.id)),
                  )
                : await authorized(c, async (client, actor) => {
                      await cancel(client, actor.id, id);
                      return { ok: true };
                  });
        await cleanupUpload(c, id);
        return c.json(result);
    });
}
attachmentRoutes.get("/attachments/:id/content", async (c) => {
    const file = await authorized(c, (client, actor) =>
        metadata(client, actor.id, pathId(c)),
    );
    return streamAttachment(c, file);
});
attachmentRoutes.get("/workspaces/:id/storage", async (c) =>
    c.json(
        await authorized(c, (client, actor) =>
            usage(client, pathId(c), actor.id),
        ),
    ),
);
attachmentRoutes.post("/workspaces/:id/storage", async (c) => {
    const { quota } = await input(
        c,
        z.strictObject({ quota: z.int().nonnegative() }),
    );
    return c.json(
        await authorized(c, (client, actor) =>
            setQuota(client, pathId(c), actor.id, quota),
        ),
    );
});

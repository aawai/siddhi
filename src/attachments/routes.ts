import { Hono } from "hono";
import { z } from "zod";
import { Readable } from "node:stream";
import {
    attachmentStart,
    chunkBytes,
    chunkOffset,
} from "../../shared/attachments.ts";
import type { Environment } from "../app.ts";
import { authorized, input, pathId } from "../api.ts";
import { notFound, Rejection } from "../write.ts";
import { errorCode } from "../database/storage.ts";
import { discardPart, inlineImages, objectPath, privateFile } from "./files.ts";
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
    const offsets = c.req.queries("offset");
    const offset = chunkOffset.safeParse(offsets?.[0]);
    if (
        !offset.success ||
        offsets?.length !== 1 ||
        c.req.header("content-type") !== "application/octet-stream"
    )
        throw new Rejection(
            400,
            "INVALID_INPUT",
            "请提供正确的分片位置与二进制内容",
        );
    const bytes = Buffer.from(await c.req.arrayBuffer());
    if (!bytes.length || bytes.length > chunkBytes)
        throw new Rejection(400, "INVALID_INPUT", "分片大小无效");
    const result = await authorized(c, (client, actor) =>
        receive(c.get("db"), client, actor.id, pathId(c), offset.data, bytes),
    );
    return c.json(result);
});
for (const action of ["complete", "cancel"] as const) {
    attachmentRoutes.post("/attachments/:id/" + action, async (c) => {
        const id = pathId(c);
        const db = c.get("db");
        const result = await authorized(c, async (client, actor) => {
            if (action === "complete")
                return complete(db, client, actor.id, id);
            await cancel(client, actor.id, id);
            return { ok: true };
        });
        // Publication or cancellation has committed. A failed unlink is safe:
        // collection can remove the unreferenced upload without a second write.
        await discardPart(db.root, db.generation, id).catch((e) =>
            console.warn(
                JSON.stringify({
                    event: "upload_cleanup_failed",
                    code: errorCode(e),
                }),
            ),
        );
        return c.json(result);
    });
}
function requestedRange(header: string | undefined, size: number) {
    if (!header) return { start: 0, end: size - 1 };
    const match = /^bytes=(\d*)-(\d*)$/.exec(header);
    if (!match || (!match[1] && !match[2])) return null;
    const start = match[1]
        ? Number(match[1])
        : Math.max(0, size - Number(match[2]));
    const end =
        match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
    return start > end || start >= size ? null : { start, end };
}
attachmentRoutes.get("/attachments/:id/content", async (c) => {
    const file = await authorized(c, (client, actor) =>
        metadata(client, actor.id, pathId(c)),
    );
    if (!file.digest) notFound();
    const header = c.req.header("Range");
    const range = requestedRange(header, file.bytes);
    c.header("Accept-Ranges", "bytes");
    if (!range) {
        c.header("Content-Range", "bytes */" + file.bytes);
        return c.body(null, 416);
    }
    const { start, end } = range;
    const inline =
        inlineImages.has(file.mime) ||
        [
            "video/mp4",
            "video/webm",
            "audio/mpeg",
            "audio/wav",
            "audio/ogg",
        ].includes(file.mime);
    const disposition =
        inline && c.req.query("download") !== "1" ? "inline" : "attachment";
    c.header("Content-Type", inline ? file.mime : "application/octet-stream");
    c.header(
        "Content-Disposition",
        `${disposition}; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, (x) => "%" + x.charCodeAt(0).toString(16))}`,
    );
    c.header("Content-Security-Policy", "default-src 'none'; sandbox");
    c.header("Cross-Origin-Resource-Policy", "same-origin");
    c.header("Content-Length", String(end - start + 1));
    if (header)
        c.header("Content-Range", `bytes ${start}-${end}/${file.bytes}`);
    const path = await objectPath(c.get("db").root, file.digest);
    const input = await privateFile(path);
    try {
        if ((await input.stat()).size !== file.bytes)
            throw new Rejection(
                503,
                "INVALID_OBJECT",
                "附件文件损坏，请联系管理员验证备份",
            );
        if (c.req.method === "HEAD") {
            await input.close();
            return c.body(null, header ? 206 : 200);
        }
        // Do not buffer the whole object in the web-stream adapter. Its default
        // count strategy measures chunks, not bytes, on a Node Readable.
        const stream = Readable.toWeb(
            input.createReadStream({ start, end, autoClose: true }),
            { strategy: { highWaterMark: 2 } },
        );
        return c.body(stream as ReadableStream<Uint8Array>, header ? 206 : 200);
    } catch (e) {
        await input.close();
        throw e;
    }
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

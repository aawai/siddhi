import { Readable } from "node:stream";
import {
    chunkBytes,
    chunkOffset,
    type AttachmentInfo,
} from "../../shared/attachments.ts";
import type { RequestContext } from "../api.ts";
import { notFound, Rejection } from "../write.ts";
import { discardPart, inlineImages, objectPath, privateFile } from "./files.ts";

export async function readChunk(c: RequestContext) {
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
    return { offset: offset.data, bytes };
}
export function cleanupUpload(c: RequestContext, id: string) {
    const db = c.get("db");
    return discardPart(db.root, db.generation, id);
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
export async function streamAttachment(
    c: RequestContext,
    file: AttachmentInfo,
) {
    if (!file.digest) notFound();
    const header = c.req.header("Range");
    const range = requestedRange(header, file.bytes);
    if (!range) {
        c.header("Accept-Ranges", "bytes");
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
            "audio/x-wav",
            "audio/ogg",
        ].includes(file.mime);
    const disposition =
        inline && c.req.query("download") !== "1" ? "inline" : "attachment";
    const path = await objectPath(c.get("db").root, file.digest);
    const input = await privateFile(path);
    try {
        if ((await input.stat()).size !== file.bytes)
            throw new Rejection(
                503,
                "INVALID_OBJECT",
                "附件文件损坏，请联系管理员验证备份",
            );
        c.header("Accept-Ranges", "bytes");
        c.header(
            "Content-Type",
            inline ? file.mime : "application/octet-stream",
        );
        c.header(
            "Content-Disposition",
            `${disposition}; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, (x) => "%" + x.charCodeAt(0).toString(16))}`,
        );
        c.header("Content-Security-Policy", "default-src 'none'; sandbox");
        c.header("Cross-Origin-Resource-Policy", "same-origin");
        c.header("Content-Length", String(end - start + 1));
        if (header)
            c.header("Content-Range", `bytes ${start}-${end}/${file.bytes}`);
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
}

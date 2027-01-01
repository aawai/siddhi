import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
    link,
    lstat,
    mkdir,
    open,
    rm,
    type FileHandle,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PoolClient } from "pg";
import { digest } from "../../shared/documents.ts";
import {
    errorCode,
    failure,
    privateDirectory,
    syncDirectory,
} from "../database/storage.ts";
import { Rejection } from "../write.ts";

// Uploads and snapshot readers may overlap. Only object collection needs
// exclusivity. A transaction owns the lock until the references are durable.
export async function retainObjects(client: PoolClient) {
    await client.query("select pg_advisory_xact_lock_shared(21037, 1)");
}

async function ensureDirectory(parent: string, name: string) {
    const path = join(parent, name);
    try {
        await mkdir(path, { mode: 0o700 });
        await syncDirectory(parent);
    } catch (e) {
        if (errorCode(e) !== "EEXIST") throw e;
    }
    return privateDirectory(path);
}
export async function objectPath(root: string, hash: string, create = false) {
    digest.parse(hash);
    const objects = await privateDirectory(join(root, "objects"));
    const shard = hash.slice(0, 2);
    const dir = create
        ? await ensureDirectory(objects, shard)
        : await privateDirectory(join(objects, shard));
    return join(dir, hash);
}
export async function partPath(root: string, generation: number, id: string) {
    return join(
        await ensureDirectory(root, "uploads"),
        `${generation}-${id}.part`,
    );
}
export async function privateFile(
    path: string,
    flags: number = constants.O_RDONLY,
) {
    const handle = await open(path, flags | constants.O_NOFOLLOW, 0o600);
    try {
        const stat = await handle.stat();
        if (
            !stat.isFile() ||
            stat.uid !== process.getuid?.() ||
            stat.mode & 0o077
        )
            throw failure("UNSAFE_PERMISSIONS");
        return handle;
    } catch (e) {
        await handle.close();
        throw e;
    }
}
export async function checkFile(path: string, bytes: number) {
    const file = await privateFile(path);
    try {
        if ((await file.stat()).size !== bytes)
            throw failure("OBJECT_SIZE_MISMATCH");
        const hash = createHash("sha256");
        for await (const chunk of file.createReadStream({ autoClose: false }))
            hash.update(chunk);
        return hash.digest("hex");
    } finally {
        await file.close();
    }
}
export async function fileVersion(path: string) {
    const { dev, ino, size, mtimeNs, ctimeNs } = await lstat(path, {
        bigint: true,
    });
    return [dev, ino, size, mtimeNs, ctimeNs].join(":");
}

// An existing object can be a concurrent publisher or an interrupted prior
// transaction. Verify it off-connection; never trust or overwrite its name.
export async function verifyExisting(
    root: string,
    hash: string,
    bytes: number,
) {
    try {
        const path = await objectPath(root, hash);
        const version = await fileVersion(path);
        if ((await checkFile(path, bytes)) !== hash)
            throw failure("CORRUPT_OBJECT");
        return version;
    } catch (error) {
        // Collection may remove an unreferenced object before publication.
        if (errorCode(error) !== "ENOENT") throw error;
        return undefined;
    }
}

export async function commitFile(
    root: string,
    part: string,
    hash: string,
    existing: string | undefined,
) {
    const destination = await objectPath(root, hash, true);
    try {
        await link(part, destination);
    } catch (e) {
        if (errorCode(e) !== "EEXIST") throw e;
        if (existing !== (await fileVersion(destination))) return false;
    }
    await syncDirectory(join(root, "objects", hash.slice(0, 2)));
    return true;
}
export async function discardPart(
    root: string,
    generation: number,
    id: string,
) {
    // Publication or cancellation has committed. Collection can retry a
    // failed unlink without changing the result of the original operation.
    try {
        const path = await partPath(root, generation, id);
        await rm(path, { force: true });
    } catch (error) {
        console.warn(
            JSON.stringify({
                event: "upload_cleanup_failed",
                code: errorCode(error),
            }),
        );
    }
}

function offsetConflict(received: number): never {
    throw new Rejection(
        409,
        "OFFSET_CONFLICT",
        "分片位置或内容不符，请核对原文件",
        { received },
    );
}
async function identical(file: FileHandle, offset: number, bytes: Buffer) {
    const stored = Buffer.allocUnsafe(bytes.length);
    const result = await file.read(stored, 0, bytes.length, offset);
    return result.bytesRead === bytes.length && bytes.equals(stored);
}
export async function appendPart(
    path: string,
    received: number,
    limit: number,
    offset: number,
    bytes: Buffer,
) {
    const end = offset + bytes.length;
    if (
        offset > received ||
        end > limit ||
        (offset < received && end > received)
    )
        offsetConflict(received);
    const file = await privateFile(
        path,
        constants.O_RDWR | (received === 0 ? constants.O_CREAT : 0),
    );
    try {
        if (offset < received) {
            if (!(await identical(file, offset, bytes)))
                offsetConflict(received);
            return received;
        }
        // A crash can leave an uncommitted tail. Never publish it or fill a
        // missing prefix with zeroes. A completed upload is never writable.
        const size = (await file.stat()).size;
        if (size < received) throw failure("INCOMPLETE_UPLOAD");
        if (size > received) await file.truncate(received);
        let written = 0;
        while (written < bytes.length) {
            const count = await file.write(
                bytes,
                written,
                bytes.length - written,
                offset + written,
            );
            if (!count.bytesWritten) throw failure("STORAGE_WRITE_FAILED");
            written += count.bytesWritten;
        }
        await file.sync();
        if (received === 0) await syncDirectory(dirname(path));
        return end;
    } finally {
        await file.close();
    }
}
export const inlineImages = new Set([
    "image/jpeg",
    "image/png",
    "image/gif",
    "image/webp",
]);
export async function checkImage(path: string, mime: string) {
    if (!inlineImages.has(mime)) return;
    const file = await privateFile(path);
    try {
        const bytes = Buffer.alloc(12);
        const { bytesRead } = await file.read(bytes);
        const valid =
            bytesRead === 12 &&
            (mime === "image/png"
                ? bytes
                      .subarray(0, 8)
                      .equals(Buffer.from("89504e470d0a1a0a", "hex"))
                : mime === "image/jpeg"
                  ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
                  : mime === "image/gif"
                    ? ["GIF87a", "GIF89a"].includes(
                          bytes.toString("latin1", 0, 6),
                      )
                    : bytes.toString("latin1", 0, 4) === "RIFF" &&
                      bytes.toString("latin1", 8, 12) === "WEBP");
        if (!valid)
            throw new Rejection(
                422,
                "INVALID_MEDIA",
                "图片内容与声明的格式不符",
            );
    } finally {
        await file.close();
    }
}

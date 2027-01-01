import { createHmac } from "node:crypto";
import type { Readable } from "node:stream";
import { z } from "zod";
import { readPrivate, failure } from "../database/storage.ts";
import { isAbsolute } from "node:path";

const safePart = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,126}$/);
const absolute = z.string().min(1).refine(isAbsolute);
const key = z.string().regex(/^[a-f0-9]{64}$/);
const mount = z.strictObject({
    type: z.literal("mount"),
    directory: absolute,
    volumeId: z.uuid(),
    signingKey: key,
});
const s3 = z.strictObject({
    type: z.literal("s3"),
    signingKey: key,
    endpoint: z.url().refine((input) => {
        const u = new URL(input);
        return (
            !u.username &&
            !u.password &&
            (input === u.origin || input === u.origin + "/") &&
            (u.protocol === "https:" ||
                (u.protocol === "http:" &&
                    ["127.0.0.1", "[::1]"].includes(u.hostname)))
        );
    }),
    region: safePart,
    bucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),
    prefix: safePart.optional(),
    accessKeyId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
    secretAccessKey: z.string().min(1).max(4096),
    sessionToken: z.string().min(1).max(8192).optional(),
});
const target = z.discriminatedUnion("type", [mount, s3]);
export type MountTarget = z.infer<typeof mount>;
export type S3Target = z.infer<typeof s3>;
export type BackupTarget = MountTarget | S3Target;
export type ArchiveFile = {
    name: string;
    path: string;
    bytes: number;
    digest: string;
};
export type ArchiveStore = {
    // Sources are private verified local files. seal.json comes last.
    publish(files: readonly ArchiveFile[]): Promise<void>;
    open(name: string): Promise<Readable>;
};

// Host-only credential file. A missing configured target is a hard failure,
// never a silent switch back to local storage.
export async function backupTarget(): Promise<BackupTarget | null> {
    const path = process.env.SIDDHI_BACKUP_TARGET_FILE;
    if (path === undefined) return null;
    try {
        if (isAbsolute(path))
            return target.parse(JSON.parse(await readPrivate(path)));
    } catch {
        // Never expose a filesystem path, Zod issue, URL or secret in an API error.
    }
    throw failure("INVALID_BACKUP_TARGET");
}

// Never persist access credentials, signing keys or URLs. A rotated sealing
// key or a new destination must not inherit an old successful status.
export function destination(target: BackupTarget | null | undefined) {
    if (target === null) return null;
    if (!target) return { type: "invalid" as const, hash: "0".repeat(64) };
    const identity =
        target.type === "mount"
            ? [target.directory, target.volumeId]
            : [
                  new URL(target.endpoint).origin,
                  target.region,
                  target.bucket,
                  target.prefix,
              ];
    const hash = createHmac("sha256", Buffer.from(target.signingKey, "hex"))
        .update(JSON.stringify(["siddhi.target", target.type, ...identity]))
        .digest("hex");
    return { type: target.type, hash };
}

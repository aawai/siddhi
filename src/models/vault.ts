import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { ProviderView } from "../../shared/providers.ts";
import type { DatabaseTarget } from "../database/target.ts";
import { Rejection } from "../write.ts";

type Binding = Pick<ProviderView, "id" | "protocol" | "baseUrl">;
export type Envelope = { wrapped: string; payload: string };

async function master(db: DatabaseTarget, create: boolean) {
    const path =
        process.env.SIDDHI_MASTER_KEY_FILE ?? join(db.root, "master.key");
    if (!isAbsolute(path)) throw new Error("KEY_PATH");
    const parent = await realpath(dirname(path));
    for (const directory of ["pgdata", "backups"]) {
        const excluded = join(db.root, directory);
        if (parent === excluded || parent.startsWith(excluded + "/"))
            throw new Error("KEY_PATH");
    }
    const file = join(parent, basename(path));
    const flags = constants.O_NOFOLLOW | constants.O_NONBLOCK;
    let handle;
    try {
        handle = await open(file, flags | constants.O_RDONLY);
    } catch (error) {
        if (!create || (error as NodeJS.ErrnoException).code !== "ENOENT")
            throw error;
        const writer = await open(
            file,
            flags | constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
            0o600,
        );
        try {
            await writer.writeFile(randomBytes(32));
            await writer.sync();
        } finally {
            await writer.close();
        }
        handle = await open(file, flags | constants.O_RDONLY);
    }
    try {
        const stat = await handle.stat();
        if (
            !stat.isFile() ||
            stat.size !== 32 ||
            stat.nlink !== 1 ||
            (stat.mode & 0o7777) !== 0o600 ||
            stat.uid !== process.getuid?.()
        )
            throw new Error("KEY_FILE");
        const key = Buffer.alloc(32);
        if ((await handle.read(key)).bytesRead !== 32)
            throw new Error("KEY_FILE");
        return key;
    } finally {
        await handle.close();
    }
}

function binding(db: DatabaseTarget, workspaceId: string, target: Binding) {
    return Buffer.from(
        JSON.stringify([
            "siddhi-provider-v1",
            db.id,
            workspaceId.toLowerCase(),
            target.id,
            target.protocol,
            target.baseUrl,
        ]),
    );
}

function encrypt(key: Buffer, aad: Buffer, value: Buffer) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad);
    const ciphertext = cipher.update(value);
    cipher.final();
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString(
        "base64",
    );
}

function decrypt(key: Buffer, aad: Buffer, value: string) {
    const data = Buffer.from(value, "base64");
    const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12), {
        authTagLength: 16,
    });
    cipher.setAAD(aad);
    cipher.setAuthTag(data.subarray(12, 28));
    const plaintext = cipher.update(data.subarray(28));
    cipher.final();
    return plaintext;
}

export async function seal(
    db: DatabaseTarget,
    workspaceId: string,
    target: Binding,
    apiKey: string,
): Promise<Envelope> {
    try {
        const key = await master(db, true);
        const aad = binding(db, workspaceId, target);
        const data = randomBytes(32);
        try {
            return {
                wrapped: encrypt(key, aad, data),
                payload: encrypt(data, aad, Buffer.from(apiKey)),
            };
        } finally {
            key.fill(0);
            data.fill(0);
        }
    } catch {
        throw new Rejection(
            503,
            "MASTER_KEY_UNAVAILABLE",
            "无法安全保存密钥，请检查主密钥文件与权限",
        );
    }
}

// Directory reads authenticate the whole envelope, never just the presence of a file.
export async function unseal(
    db: DatabaseTarget,
    workspaceId: string,
    target: Binding,
    secret: Envelope,
): Promise<Buffer | null> {
    try {
        const key = await master(db, false);
        const aad = binding(db, workspaceId, target);
        try {
            const data = decrypt(key, aad, secret.wrapped);
            try {
                return decrypt(data, aad, secret.payload);
            } finally {
                data.fill(0);
            }
        } finally {
            key.fill(0);
        }
    } catch {
        return null;
    }
}

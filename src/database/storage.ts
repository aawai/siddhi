import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
    lstat,
    mkdir,
    open,
    readdir,
    readFile,
    realpath,
    rename,
} from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { z } from "zod";

const markerName = ".siddhi-instance.json";
const credentialsName = ".siddhi-pg.json";
const marker = z.strictObject({
    installationId: z.uuid(),
    systemId: z.string().regex(/^\d+$/),
    pgMajor: z.literal([18, 19]),
    build: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    formatVersion: z.literal(1),
    updated: z
        .strictObject({ from: z.literal([18, 19]), backupId: z.uuidv7() })
        .optional(),
    switchedAt: z.iso.datetime().optional(),
});
const credentials = z.strictObject({
    admin: z.string().length(64),
    application: z.string().length(64),
});

export function failure(code: string, cause?: unknown) {
    return Object.assign(new Error(code, { cause }), { code });
}

export function errorCode(error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return typeof code === "string" && /^[A-Z0-9_]+$/.test(code)
        ? code
        : "DATABASE_ERROR";
}

export async function writePrivate(path: string, data: string) {
    const tmp = path + "." + crypto.randomUUID();
    const handle = await open(tmp, "wx", 0o600);
    try {
        await handle.writeFile(data);
        await handle.sync();
    } finally {
        await handle.close();
    }
    await rename(tmp, path);
}

export async function syncDirectory(path: string) {
    const file = await open(path, "r");
    try {
        await file.sync();
    } finally {
        await file.close();
    }
}

async function privatePath(path: string, directory: boolean) {
    const stats = await lstat(path);
    if (
        (directory ? !stats.isDirectory() : !stats.isFile()) ||
        stats.uid !== process.getuid?.() ||
        stats.mode & 0o077
    )
        throw failure("UNSAFE_PERMISSIONS");
}

export async function privateDirectory(path: string) {
    await privatePath(path, true);
    return path;
}

export async function readPrivate(path: string) {
    await privatePath(path, false);
    return readFile(path, "utf8");
}

// Both locks are kernel-owned and released even on SIGKILL. Darwin lacks
// abstract sockets; a loopback port collision must fail closed, never retry
// on a different port. Directory identity also covers case-insensitive paths.
export async function lockRoot(path: string, create: boolean) {
    if (create) await mkdir(path, { recursive: true, mode: 0o700 });
    await privatePath(path, true);
    const root = await realpath(path);
    const lock = createServer((socket) => socket.destroy());
    lock.maxConnections = 0;
    try {
        if (process.platform === "darwin") {
            const { dev, ino } = await lstat(root, { bigint: true });
            const key = createHash("sha256").update(`${dev}:${ino}`).digest();
            lock.listen({
                host: "127.0.0.1",
                port: 1024 + (key.readUInt32BE() % (49152 - 1024)),
                exclusive: true,
            });
        } else {
            const key = createHash("sha256").update(root).digest("hex");
            lock.listen("\0siddhi-" + key);
        }
        await once(lock, "listening");
    } catch (error) {
        if (lock.listening) lock.close();
        if (errorCode(error) === "EADDRINUSE")
            throw failure("ALREADY_RUNNING", error);
        throw error;
    }
    return {
        root,
        release: () =>
            new Promise<void>((resolve, reject) =>
                lock.close((err) => (err ? reject(err) : resolve())),
            ),
    };
}

export async function readMarker(root: string) {
    return marker.parse(JSON.parse(await readPrivate(join(root, markerName))));
}

export async function installation(root: string, create: boolean) {
    const entries = await readdir(root);
    const pgdata = join(root, "pgdata");
    if (!entries.length && create) {
        const keys = {
            admin: randomBytes(32).toString("hex"),
            application: randomBytes(32).toString("hex"),
        };
        await writePrivate(join(root, credentialsName), JSON.stringify(keys));
        for (const dir of ["objects", "backups", "journal"])
            await mkdir(join(root, dir), { mode: 0o700 });
        return {
            keys,
            pgdata,
            id: null,
            systemId: undefined,
            pgMajor: 19 as const,
        };
    }
    if (!entries.includes(markerName)) throw failure("UNKNOWN_DIRECTORY");
    try {
        const info = await readMarker(root);
        const keys = credentials.parse(
            JSON.parse(await readPrivate(join(root, credentialsName))),
        );
        for (const dir of ["pgdata", "objects", "backups", "journal"])
            await privatePath(join(root, dir), true);
        return {
            keys,
            pgdata,
            id: info.installationId,
            systemId: info.systemId,
            pgMajor: info.pgMajor,
            build: info.build,
            updated: info.updated,
            switchedAt: info.switchedAt,
        };
    } catch (error) {
        throw failure("INVALID_INSTALLATION", error);
    }
}

export async function markInstalled(
    root: string,
    installationId: string,
    systemId: string,
    {
        pgMajor = 19,
        switchedAt,
        build,
        updated,
    }: Partial<
        Pick<
            z.infer<typeof marker>,
            "pgMajor" | "switchedAt" | "build" | "updated"
        >
    > = {},
) {
    const info = marker.parse({
        installationId,
        systemId,
        pgMajor,
        build,
        updated,
        formatVersion: 1,
        switchedAt,
    });
    await writePrivate(join(root, markerName), JSON.stringify(info));
    await syncDirectory(root);
}

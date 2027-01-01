import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { removeStage } from "./layout.ts";
import { lstat, mkdtemp, open, realpath, rename } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "pg";
import { z } from "zod";
import { checkObjects, consistentDump, objectManifest } from "./objects.ts";
import { pgBinary } from "./runtime.ts";
import {
    failure,
    privateDirectory,
    readPrivate,
    writePrivate,
    syncDirectory,
} from "./storage.ts";
import type { DatabaseTarget } from "./target.ts";

export const manifest = z.strictObject({
    id: z.uuidv7(),
    installationId: z.uuid(),
    generation: z.int().positive(),
    createdAt: z.iso.datetime(),
    checksum: z.string().regex(/^[a-f0-9]{64}$/),
    kind: z.enum(["manual", "migration", "scheduled"]),
    objects: objectManifest.optional(),
    pgMajor: z.literal(18).optional(),
});
export type Manifest = z.infer<typeof manifest>;
type Connection = DatabaseTarget["connection"];

async function archiveTool(
    tool: "pg_dump" | "pg_restore",
    args: string[],
    connection?: Connection,
    output?: number,
    pgMajor?: DatabaseTarget["pgMajor"],
) {
    const env: NodeJS.ProcessEnv = { LC_ALL: "C", PGCONNECT_TIMEOUT: "5" };
    if (connection) {
        env.PGHOST = connection.host;
        env.PGPORT = String(connection.port);
        env.PGUSER = connection.user;
        env.PGPASSWORD = connection.password;
        args.unshift("--no-password", "--dbname", connection.database);
    }
    // Never capture tool diagnostics: they can include SQL and row contents.
    const child = spawn(pgBinary(tool, pgMajor), ["--format=custom", ...args], {
        env,
        stdio: ["ignore", output ?? "ignore", "ignore"],
    });
    const [status] = await once(child, "close");
    if (status !== 0)
        throw failure(
            tool === "pg_dump" ? "PG_DUMP_FAILED" : "PG_RESTORE_FAILED",
        );
}

async function backupsDirectory(root: string) {
    await privateDirectory(root);
    return privateDirectory(join(root, "backups"));
}

async function checksum(path: string) {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077)
        throw failure("UNSAFE_PERMISSIONS");
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest("hex");
}

export async function snapshot(
    db: DatabaseTarget,
    info: Omit<Manifest, "checksum" | "objects">,
) {
    const backups = await backupsDirectory(db.root);
    const staging = await mkdtemp(join(backups, ".creating-"));
    try {
        const path = join(staging, "data.dump");
        const objects = await consistentDump(db, staging, async (token) => {
            const file = await open(path, "wx", 0o600);
            try {
                await archiveTool(
                    "pg_dump",
                    ["--no-owner", "--no-acl", "--snapshot=" + token],
                    db.connection,
                    file.fd,
                    db.pgMajor,
                );
                await file.sync();
            } finally {
                await file.close();
            }
        });
        // Decode the payload as well as the table of contents before publication.
        await archiveTool("pg_restore", ["--file=/dev/null", path]);
        const saved = manifest.parse({
            ...info,
            ...(db.pgMajor === 18 ? { pgMajor: db.pgMajor } : {}),
            ...(objects.length ? { objects } : {}),
            checksum: await checksum(path),
        });
        await writePrivate(
            join(staging, "manifest.json"),
            JSON.stringify(saved),
        );
        await syncDirectory(staging);
        await rename(staging, join(backups, saved.id));
        await syncDirectory(backups);
        return saved;
    } catch (error) {
        try {
            await removeStage(staging);
        } catch (cleanup) {
            // The final rename may already have succeeded before a directory sync failed.
            if ((cleanup as NodeJS.ErrnoException).code !== "ENOENT")
                throw cleanup;
        }
        throw error;
    }
}

export async function readBackup(
    db: DatabaseTarget,
    input: string,
): Promise<Manifest> {
    try {
        const id = manifest.shape.id.parse(input).toLowerCase();
        const backups = await backupsDirectory(db.root);
        const dir = await privateDirectory(join(backups, id));
        const saved = manifest.parse(
            JSON.parse(await readPrivate(join(dir, "manifest.json"))),
        );
        if (
            saved.id !== id ||
            saved.installationId !== db.id ||
            saved.checksum !== (await checksum(join(dir, "data.dump")))
        )
            throw failure("INVALID_BACKUP");
        await checkObjects(dir, saved);
        return saved;
    } catch {
        throw failure("INVALID_BACKUP");
    }
}

async function requireBlankTarget(source: Connection, target: Connection) {
    if (
        !target.host.startsWith("/") ||
        target.user !== source.user ||
        target.database !== source.database ||
        (await realpath(target.host)) === source.host
    )
        throw failure("INVALID_RESTORE_TARGET");
    await privateDirectory(target.host);
    const client = new Client({
        ...target,
        ssl: false,
        connectionTimeoutMillis: 5000,
    });
    await client.connect();
    try {
        const objects = await client.query(`
            select 1 from pg_namespace where nspname !~ '^pg_' and nspname not in ('public', 'information_schema')
            union all select 1 from pg_class where relnamespace = 'public'::regnamespace
            union all select 1 from pg_proc where pronamespace = 'public'::regnamespace
            union all select 1 from pg_type where typnamespace = 'public'::regnamespace
            union all select 1 from pg_extension where extname <> 'plpgsql'
            limit 1`);
        if (objects.rowCount) throw failure("INVALID_RESTORE_TARGET");
    } finally {
        await client.end();
    }
}

export async function restoreBackup(
    db: DatabaseTarget,
    id: string,
    target: Connection,
): Promise<Manifest> {
    const saved = await readBackup(db, id);
    await requireBlankTarget(db.connection, target);
    await archiveTool(
        "pg_restore",
        [
            "--single-transaction",
            "--exit-on-error",
            "--no-owner",
            "--no-acl",
            join(db.root, "backups", saved.id, "data.dump"),
        ],
        target,
    );
    return saved;
}

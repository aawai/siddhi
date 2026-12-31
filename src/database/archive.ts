import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { lstat, mkdtemp, open, realpath, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "pg";
import { z } from "zod";
import { pgBinary } from "./runtime.ts";
import {
    errorCode,
    failure,
    readPrivate,
    writePrivate,
    syncDirectory,
} from "./storage.ts";
import type { DatabaseTarget } from "./target.ts";

const manifest = z.strictObject({
    id: z.uuidv7(),
    installationId: z.uuid(),
    generation: z.int().positive(),
    createdAt: z.iso.datetime(),
    checksum: z.string().regex(/^[a-f0-9]{64}$/),
    kind: z.enum(["manual", "migration"]),
});
export type Manifest = z.infer<typeof manifest>;
type Connection = DatabaseTarget["connection"];

async function archiveTool(
    tool: "pg_dump" | "pg_restore",
    args: string[],
    connection?: Connection,
    output?: number,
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
    const child = spawn(pgBinary(tool), ["--format=custom", ...args], {
        env,
        stdio: ["ignore", output ?? "ignore", "ignore"],
    });
    const [status] = await once(child, "close");
    if (status !== 0)
        throw failure(
            tool === "pg_dump" ? "PG_DUMP_FAILED" : "PG_RESTORE_FAILED",
        );
}

async function privateDirectory(path: string) {
    const stat = await lstat(path);
    if (
        !stat.isDirectory() ||
        stat.uid !== process.getuid?.() ||
        stat.mode & 0o077
    )
        throw failure("UNSAFE_PERMISSIONS");
    return path;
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

async function snapshot(db: DatabaseTarget, info: Omit<Manifest, "checksum">) {
    const backups = await backupsDirectory(db.root);
    const staging = await mkdtemp(join(backups, ".creating-"));
    try {
        const path = join(staging, "data.dump");
        const file = await open(path, "wx", 0o600);
        try {
            await archiveTool(
                "pg_dump",
                ["--no-owner", "--no-acl"],
                db.connection,
                file.fd,
            );
            await file.sync();
        } finally {
            await file.close();
        }
        // Decode the payload as well as the table of contents before publication.
        await archiveTool("pg_restore", ["--file=/dev/null", path]);
        const saved = manifest.parse({
            ...info,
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
        await rm(staging, { recursive: true, force: true });
        throw error;
    }
}

export async function createBackup(
    db: DatabaseTarget,
    kind: Manifest["kind"],
): Promise<Manifest> {
    const result = await db.pool.query<{ id: string; recording: boolean }>(
        `select uuidv7() as id, to_regclass('public.backups') is not null as recording`,
    );
    const { id, recording } = result.rows[0]!;
    if (!recording && kind !== "migration")
        throw failure("BACKUP_SCHEMA_REQUIRED");
    const createdAt = new Date().toISOString();
    const info = {
        id,
        installationId: db.id,
        generation: db.generation,
        kind,
        createdAt,
    };
    if (!recording) return snapshot(db, info);

    // Record the outcome after pg_dump so a restored snapshot cannot contain
    // its own permanently unfinished backup record.
    let saved: Manifest | undefined;
    let reason: string | undefined;
    try {
        saved = await snapshot(db, info);
        return saved;
    } catch (error) {
        reason = errorCode(error);
        throw error;
    } finally {
        await db.pool.query(
            `insert into backups (id, installation_id, generation, trigger_kind,
                created_at, state, checksum, error_code, finished_at)
             values ($1, $2, $3, $4, $5, $6, $7, $8, now())`,
            [
                id,
                db.id,
                db.generation,
                kind,
                createdAt,
                saved ? "verified" : "failed",
                saved?.checksum,
                reason,
            ],
        );
    }
}

export async function readBackup(
    db: DatabaseTarget,
    id: string,
): Promise<Manifest> {
    try {
        const backups = await backupsDirectory(db.root);
        const dir = await privateDirectory(
            join(backups, manifest.shape.id.parse(id)),
        );
        const saved = manifest.parse(
            JSON.parse(await readPrivate(join(dir, "manifest.json"))),
        );
        if (
            saved.id !== id ||
            saved.installationId !== db.id ||
            saved.checksum !== (await checksum(join(dir, "data.dump")))
        )
            throw failure("INVALID_BACKUP");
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
            join(db.root, "backups", id, "data.dump"),
        ],
        target,
    );
    return saved;
}

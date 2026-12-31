import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
    appendFile,
    readFile,
    readdir,
    rename,
    rm,
    symlink,
    writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
    createBackup,
    readBackup,
    restoreBackup,
} from "../../src/database/archive.ts";
import { database, dataRoot } from "../support/database.ts";

test("a failed dump records the failure without replacing the verified copy", async (t) => {
    const db = await database(t);
    const saved = await createBackup(db, "manual");
    const backups = join(db.root, "backups");
    const dir = join(backups, saved.id);
    const data = await readFile(join(dir, "data.dump"));
    assert.equal(data.toString("ascii", 0, 5), "PGDMP");
    assert.equal(
        createHash("sha256").update(data).digest("hex"),
        saved.checksum,
    );
    assert.deepEqual(
        JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")),
        {
            id: saved.id,
            installationId: db.id,
            generation: db.generation,
            checksum: saved.checksum,
            kind: "manual",
            createdAt: saved.createdAt,
        },
    );
    await assert.rejects(
        createBackup(
            { ...db, connection: { ...db.connection, password: "incorrect" } },
            "migration",
        ),
        { code: "PG_DUMP_FAILED" },
    );
    assert.deepEqual(await readdir(backups), [saved.id]);
    assert.deepEqual(await readBackup(db, saved.id), saved);
    const records = await db.pool.query(
        `select trigger_kind, state, checksum, error_code, finished_at is not null as finished
         from backups order by id`,
    );
    assert.deepEqual(records.rows, [
        {
            trigger_kind: "manual",
            state: "verified",
            checksum: saved.checksum,
            error_code: null,
            finished: true,
        },
        {
            trigger_kind: "migration",
            state: "failed",
            checksum: null,
            error_code: "PG_DUMP_FAILED",
            finished: true,
        },
    ]);
});

test("restore rejects a live or populated destination and corrupt or foreign archives", async (t) => {
    const db = await database(t);
    const other = await database(t);
    const saved = await createBackup(db, "manual");
    await assert.rejects(restoreBackup(db, saved.id, db.connection), {
        code: "INVALID_RESTORE_TARGET",
    });
    await assert.rejects(restoreBackup(db, saved.id, other.connection), {
        code: "INVALID_RESTORE_TARGET",
    });
    await assert.rejects(readBackup({ ...db, id: other.id }, saved.id), {
        code: "INVALID_BACKUP",
    });
    const dir = join(db.root, "backups", saved.id);
    await appendFile(join(dir, "data.dump"), "corruption");
    await assert.rejects(readBackup(db, saved.id), { code: "INVALID_BACKUP" });
    await writeFile(join(dir, "manifest.json"), "{");
    await assert.rejects(readBackup(db, saved.id), { code: "INVALID_BACKUP" });
});

test("backup paths reject traversal and symlinks even to valid private data", async (t) => {
    const db = await database(t);
    const outside = await dataRoot(t);
    const { id } = await createBackup(db, "manual");
    const backups = join(db.root, "backups");
    const dir = join(backups, id);
    await assert.rejects(readBackup(db, `../backups/${id}`), {
        code: "INVALID_BACKUP",
    });
    for (const name of ["data.dump", "manifest.json"]) {
        const local = join(dir, name);
        const external = join(outside, name);
        await rename(local, external);
        await symlink(external, local);
        await assert.rejects(readBackup(db, id), { code: "INVALID_BACKUP" });
        await rename(external, local);
    }
    await rename(dir, join(outside, id));
    await symlink(join(outside, id), dir);
    await assert.rejects(readBackup(db, id), { code: "INVALID_BACKUP" });
    await rm(dir);
    await rm(backups, { recursive: true });
    await symlink(outside, backups);
    await assert.rejects(readBackup(db, id), { code: "INVALID_BACKUP" });
    await assert.rejects(createBackup(db, "migration"), {
        code: "UNSAFE_PERMISSIONS",
    });
    assert.deepEqual(await readdir(outside), [id]);
});

test("pre-migration snapshots do not require the backups table", async (t) => {
    const db = await database(t);
    await db.pool.query("drop table backups");
    const saved = await createBackup(db, "migration");
    assert.deepEqual(await readBackup(db, saved.id), saved);
    await assert.rejects(createBackup(db, "manual"), {
        code: "BACKUP_SCHEMA_REQUIRED",
    });
});

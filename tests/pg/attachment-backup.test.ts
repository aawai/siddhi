import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { mkdir, readFile, statfs, utimes, writeFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { openDatabase } from "../../src/database/instance.ts";
import { readBackup } from "../../src/database/archive.ts";
import { createBackup } from "../../src/database/backup.ts";
import {
    objectPath,
    partPath,
    retainObjects,
} from "../../src/attachments/files.ts";
import { runScheduledBackup } from "../../src/backups/schedule.ts";
import { collectUnused } from "../../src/backups/collection.ts";
import { transaction } from "../../src/write.ts";
import type { BackupStatus } from "../../shared/backups.ts";
import type { AttachmentInfo } from "../../shared/attachments.ts";
import { rootForRecovery } from "../support/database.ts";
import { threePeople, rejected } from "../support/identity.ts";
import { signedDelivery } from "../support/delivery.ts";

const hash = (value: Buffer) =>
    createHash("sha256").update(value).digest("hex");
test("S13 · 定时备份与分片并发，同一快照导出引用，在隔离恢复后再切换", async (t) => {
    const root = await rootForRecovery(t);
    const db = await openDatabase(root);
    try {
        const people = await threePeople(t, db);
        const { api, a, b } = people;
        await signedDelivery(people);
        const { id: itemId } = (
            await db.pool.query(
                "select id from items where accepted_id is not null",
            )
        ).rows[0];
        async function start(data: Buffer<ArrayBuffer>) {
            const file = await a.write<AttachmentInfo>("/attachments", {
                operationId: crypto.randomUUID(),
                itemId,
                bytes: data.length,
                mime: "text/plain",
                name: "核验.txt",
            });
            const path = "/attachments/" + file.id;
            await a.json(
                await a.send(path + "/chunks?offset=0", {
                    method: "POST",
                    headers: {
                        Origin: api.origin,
                        "Content-Type": "application/octet-stream",
                    },
                    body: data,
                }),
            );
            return {
                id: file.id,
                finish: () => a.write<AttachmentInfo>(path + "/complete"),
            };
        }
        const saved = Buffer.from("before the scheduled snapshot");
        const first = await start(saved);
        const postPoint = Buffer.from("not part of snapshot");
        const later = await start(postPoint);
        await first.finish();
        await rejected(await b.send("/backups"), 403, "FORBIDDEN");
        const config = { intervalMinutes: 1, expectedNext: null, runNow: true };
        await rejected(
            await b.post("/backups/schedule", config),
            403,
            "FORBIDDEN",
        );
        await a.write("/backups/schedule", config);
        await rejected(
            await a.post("/backups/schedule", config),
            409,
            "SCHEDULE_STALE",
        );
        // Keep pg_dump behind a real ACCESS EXCLUSIVE lock after its exporter has
        // taken the snapshot. An in-progress upload can still finish, but GC skips.
        const lock = await db.pool.connect();
        let tick;
        try {
            await lock.query("begin");
            await lock.query(
                "lock table item_comments in access exclusive mode",
            );
            const started = performance.now();
            tick = runScheduledBackup(db);
            while (
                !(
                    await db.pool.query(
                        `select from pg_locks where locktype='advisory' and classid=21037 and objid=1 and granted`,
                    )
                ).rowCount
            ) {
                if (performance.now() - started > 5000)
                    assert.fail("backup did not take the shared GC fence");
                await wait(5);
            }
            assert.equal(await runScheduledBackup(db), null);
            assert.equal((await collectUnused(db)).skipped, true);
            await later.finish();
        } finally {
            await lock.query("rollback");
            lock.release();
        }
        const result = await tick;
        assert.ok(result?.point, result?.error ?? "no backup");
        const point = result.point;
        assert.equal(point.kind, "scheduled");
        assert.deepEqual(point.objects, [
            {
                digest: hash(saved),
                bytes: saved.length,
                attachments: [first.id],
            },
        ]);
        assert.equal(
            (await a.read<BackupStatus>("/backups")).lastSuccess?.id,
            point.id,
        );
        assert.equal(await runScheduledBackup(db), null);
        // Failure before obtaining an archive ID must not be hidden by the prior success.
        await db.pool.query(
            "update backup_schedule set last_at=clock_timestamp(),last_error='DATABASE_ERROR'",
        );
        const failed = await a.read<BackupStatus>("/backups");
        assert.equal(failed.lastError, "DATABASE_ERROR");
        assert.equal(failed.lastSuccess?.id, point.id);
        const live = await objectPath(root, hash(saved));
        const dir = join(root, "backups", point.id);
        const archived = join(dir, "objects", hash(saved));
        await writeFile(live, "live corruption");
        assert.deepEqual(await readFile(archived), saved);
        assert.equal((await db.restore(point.id, false)).counts.signatures, 2);
        assert.equal(await readFile(live, "utf8"), "live corruption");
        await writeFile(archived, Buffer.alloc(saved.length));
        await assert.rejects(readBackup(db, point.id), {
            code: "INVALID_BACKUP",
        });
        await writeFile(archived, saved);
        await writeFile(
            join(dir, "manifest.json"),
            JSON.stringify({ ...point, objects: [] }),
        );
        await assert.rejects(db.restore(point.id, false), {
            code: "ATTACHMENT_MANIFEST_MISMATCH",
        });
        await writeFile(join(dir, "manifest.json"), JSON.stringify(point));
        await db.restore(point.id, true);
        const fresh = await openDatabase(root);
        try {
            assert.equal(fresh.safeMode, true);
            assert.equal(fresh.generation, db.generation + 1);
            assert.deepEqual(await readFile(live), saved);
            const retained = await objectPath(root, hash(postPoint));
            const old = new Date(Date.now() - 10 * 86400000);
            await utimes(retained, old, old);
            await collectUnused(fresh);
            assert.deepEqual(await readFile(retained), postPoint);
            assert.deepEqual(
                (
                    await fresh.pool.query(
                        "select id from attachments where digest is not null",
                    )
                ).rows,
                [{ id: first.id }],
            );
            assert.equal(
                (await fresh.pool.query("select from sessions")).rowCount,
                0,
            );
            assert.equal(
                (await fresh.pool.query("select from signatures")).rowCount,
                2,
            );
        } finally {
            await fresh.stop();
        }
    } finally {
        await db.stop();
    }
});

test("S13 · 空间不足保留上一个已校验副本；回收只清过期暂存与无引用对象", async (t) => {
    const root = await rootForRecovery(t);
    const db = await openDatabase(root);
    try {
        const { a, scope, actorId } = await threePeople(t, db);
        const { id: itemId } = await a.write("/items", {
            operationId: crypto.randomUUID(),
            ...scope,
            title: "回收边界",
        });
        const live = await a.write<AttachmentInfo>("/attachments", {
            operationId: crypto.randomUUID(),
            itemId,
            name: "保留",
            mime: "text/plain",
            bytes: 10,
        });
        const path = await partPath(root, db.generation, live.id);
        const stale = new Date(Date.now() - 9 * 86400000);
        await writeFile(path, "waiting", { mode: 0o600 });
        await utimes(path, stale, stale);
        const orphan = await objectPath(
            root,
            hash(Buffer.from("orphan")),
            true,
        );
        await writeFile(orphan, "orphan", { mode: 0o600 });
        await utimes(orphan, stale, stale);
        await transaction(db.pool, async (client) => {
            await retainObjects(client);
            assert.equal((await collectUnused(db)).skipped, true);
        });
        assert.equal((await collectUnused(db)).removed, 1);
        await assert.rejects(readFile(orphan), { code: "ENOENT" });
        assert.equal(await readFile(path, "utf8"), "waiting");
        // An unknown retired cluster freezes immutable object deletion, not
        // cancellation and release of stale upload reservations.
        await mkdir(join(root, "pgdata.before-2"), { mode: 0o700 });
        await writeFile(orphan, "orphan", { mode: 0o600 });
        await utimes(orphan, stale, stale);
        await db.pool.query(
            `update attachments set updated_at=now()-interval '8 days' where id=$1`,
            [live.id],
        );
        assert.equal((await collectUnused(db)).removed, 1);
        assert.equal(await readFile(orphan, "utf8"), "orphan");
        await assert.rejects(readFile(path), { code: "ENOENT" });
        await rejected(
            await a.send("/attachments/" + live.id),
            404,
            "NOT_FOUND",
        );
        const previous = await createBackup(db, "manual");
        // Exercise the physical capacity gate without filling the host volume:
        // reserve a manifest larger than this mount has available, inside this DB only.
        const space = await statfs(root, { bigint: true });
        const bytes = space.bavail * space.bsize + 1024n ** 3n;
        const fake = "a".repeat(64);
        await db.pool.query(
            "insert into storage_objects(digest,bytes) values($1,$2)",
            [fake, bytes],
        );
        await db.pool.query(
            `insert into attachments(workspace_id,item_id,owner_id,name,mime,bytes,received,generation,digest,completed_at)
        values($1,$2,$3,'over-capacity','application/octet-stream',$4,$4,$5,$6,now())`,
            [scope.workspaceId, itemId, actorId, bytes, db.generation, fake],
        );
        await a.write("/backups/schedule", {
            intervalMinutes: 30,
            expectedNext: null,
            runNow: true,
        });
        const failed = await runScheduledBackup(db);
        assert.equal(failed?.error, "ENOSPC");
        const status = await a.read<BackupStatus>("/backups");
        assert.equal(status.lastAttempt?.error, "ENOSPC");
        assert.equal(status.lastSuccess?.id, previous.id);
        assert.deepEqual(await readBackup(db, previous.id), previous);
        assert.equal((await db.restore(previous.id, false)).switched, false);
    } finally {
        await db.stop();
    }
});

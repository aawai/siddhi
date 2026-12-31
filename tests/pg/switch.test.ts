import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { stat, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { createBackup } from "../../src/database/backup.ts";
import { openDatabase } from "../../src/database/instance.ts";
import { readPrivate } from "../../src/database/storage.ts";
import {
    issueRecoveryToken,
    resumeAccess,
    reviewAccess,
} from "../../src/database/recovery-access.ts";
import { beginSwitch } from "../../src/database/switch.ts";
import { reserveStage, stagedData } from "../../src/database/stages.ts";
import { prepareRestore } from "../../src/database/isolation.ts";
import { dataRoot } from "../support/database.ts";
import {
    mkdtemp,
    mkdir,
    rm,
    symlink,
    unlink,
    link as hardlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";

async function rootForRecovery(t: import("node:test").TestContext) {
    const root = await mkdtemp(join(tmpdir(), "siddhi-restore-"));
    t.after(async () => {
        await promisify(execFile)("chmod", ["-R", "u+rwX", root]);
        await rm(root, { recursive: true, force: true });
    });
    return root;
}

test("manual backup verifies in isolation, cuts over to a new generation, and starts closed on every restart", async (t) => {
    const root = await rootForRecovery(t);
    const db = await openDatabase(root);
    const marker = join(root, ".siddhi-instance.json");
    const point = await createBackup(db, "manual");
    const before = await readFile(marker, "utf8");
    await db.pool.query(
        "insert into accounts(handle,password_hash) values('after-backup','not-restored')",
    );
    try {
        const rehearsal = await db.restore(point.id, false);
        assert.deepEqual(rehearsal.counts, {
            documents: 0,
            candidates: 0,
            signatures: 0,
        });
        assert.equal(rehearsal.switched, false);
        assert.equal(await readFile(marker, "utf8"), before);
        assert.equal((await db.pool.query("select from accounts")).rowCount, 1);
        assert.equal(await db.ready(), true);
        const switched = await db.restore(point.id, true);
        assert.equal(switched.switched, true);
    } finally {
        await db.stop();
    }
    assert.equal(
        (await stat(join(root, "pgdata.before-2"))).mode & 0o777,
        0o500,
    );
    assert.equal(
        (await stat(join(root, "pgdata.before-2", "PG_VERSION"))).mode & 0o777,
        0o400,
    );
    assert.notEqual(
        JSON.parse(await readFile(marker, "utf8")).systemId,
        JSON.parse(before).systemId,
    );
    const first = await openDatabase(root);
    try {
        assert.equal(first.id, db.id);
        assert.equal(first.generation, 2);
        assert.equal(first.safeMode, true);
        assert.equal(await first.ready(), false);
        assert.equal(
            (await first.pool.query("select from accounts")).rowCount,
            0,
        );
        await issueRecoveryToken(first);
    } finally {
        await first.stop();
    }
    const second = await openDatabase(root);
    try {
        assert.equal(second.safeMode, true);
        assert.equal(await second.ready(), false);
        const proof = await readPrivate(join(root, "recovery-token"));
        await resumeAccess(second, proof, {
            generation: second.generation,
            backupId: point.id,
            userIds: [],
            memberships: [],
            projects: [],
        });
    } finally {
        await second.stop();
    }
    const reopened = await openDatabase(root);
    try {
        assert.equal(await reopened.ready(), true);
        assert.equal(reopened.generation, 2);
    } finally {
        await reopened.stop();
    }
});

test("crash between directory renames resumes with the old cluster retained and the restored cluster frozen", async (t) => {
    const root = await rootForRecovery(t);
    const db = await openDatabase(root);
    const point = await createBackup(db, "manual");
    const manifest = JSON.parse(
        await readPrivate(join(root, ".siddhi-instance.json")),
    );
    const keys = JSON.parse(await readPrivate(join(root, ".siddhi-pg.json")));
    const stage = await prepareRestore(db, keys, point.id, true);
    await db.stop();
    await beginSwitch(root, {
        installationId: db.id,
        generation: 2,
        previous: manifest.systemId,
        replacement: stage.systemId,
        stage: stage.stage,
    });
    await rename(join(root, "pgdata"), join(root, "pgdata.before-2"));
    const beforeSwitch = Date.now();
    const recovered = await openDatabase(root);
    try {
        assert.equal(recovered.safeMode, true);
        const review = await reviewAccess(recovered);
        assert.ok(new Date(review.switchAt).getTime() >= beforeSwitch);
        assert.equal(
            review.switchAt,
            JSON.parse(await readPrivate(join(root, ".siddhi-instance.json")))
                .switchedAt,
        );
        assert.equal(recovered.generation, 2);
        assert.equal(await recovered.ready(), false);
        assert.equal(
            (await stat(join(root, "pgdata.before-2"))).mode & 0o777,
            0o500,
        );
        assert.equal(
            (await readdir(root)).includes(".siddhi-switch.json"),
            false,
        );
        await assert.rejects(stat(stagedData(root, stage.stage)), {
            code: "ENOENT",
        });
    } finally {
        await recovered.stop();
    }
});

test("damaged recovery point never replaces live files", async (t) => {
    const root = await dataRoot(t);
    const db = await openDatabase(root);
    try {
        const point = await createBackup(db, "manual");
        const path = join(root, ".siddhi-instance.json");
        const original = await readFile(path, "utf8");
        await writeFile(
            join(root, "backups", point.id, "data.dump"),
            "incomplete",
        );
        await assert.rejects(db.restore(point.id, true));
        assert.equal(await db.ready(), true);
        assert.equal(await readFile(path, "utf8"), original);
        assert.equal(
            (await readdir(root)).some((name) => name.startsWith(".restore-")),
            false,
        );
    } finally {
        await db.stop();
    }
});

function admin(root: string, ...args: string[]) {
    return promisify(execFile)(
        process.execPath,
        [
            "--import",
            "./scripts/offline.ts",
            "--import",
            "reylo/register",
            "scripts/admin.ts",
            ...args,
        ],
        { env: { ...process.env, SIDDHI_DATA: root } },
    );
}

test("CLI refuses to claim an empty root but restores an installation that can no longer migrate", async (t) => {
    const root = await rootForRecovery(t);
    await assert.rejects(
        admin(root, "restore", crypto.randomUUID()),
        /CONFIRMATION_REQUIRED/,
    );
    await assert.rejects(admin(root, "backup"), /UNKNOWN_DIRECTORY/);
    assert.deepEqual(await readdir(root), []);
    const created = await openDatabase(root);
    await created.stop();
    const { backup } = JSON.parse((await admin(root, "backup")).stdout);
    const drifted = await openDatabase(root);
    try {
        await drifted.pool.query(
            "alter table installation add column uncontrolled integer",
        );
    } finally {
        await drifted.stop();
    }
    await assert.rejects(openDatabase(root), { code: "MIGRATION_FAILED" });
    assert.equal(
        JSON.parse(
            (await admin(root, "verify", backup.id.toUpperCase())).stdout,
        ).switched,
        false,
    );
    assert.equal(
        JSON.parse(
            (await admin(root, "restore", backup.id.toUpperCase(), "--confirm"))
                .stdout,
        ).switched,
        true,
    );
    // Frozen is not a dead end: an operator can select a different point.
    const frozen = await openDatabase(root, "admin");
    try {
        assert.equal(await frozen.ready(), false);
        assert.equal((await frozen.restore(backup.id, false)).switched, false);
    } finally {
        await frozen.stop();
    }
    await admin(root, "recovery-token");
    const review = JSON.parse((await admin(root, "review")).stdout);
    assert.equal(review.generation, 2);
    assert.equal(review.backupId, backup.id);
    const file = join(root, "review.json");
    await writeFile(
        file,
        JSON.stringify({
            generation: review.generation,
            backupId: review.backupId.toUpperCase(),
            userIds: [],
            memberships: [],
            projects: [],
        }),
        { mode: 0o600 },
    );
    assert.equal(
        JSON.parse((await admin(root, "resume", file, "--confirm")).stdout)
            .manualAccess,
        true,
    );
    const recovered = await openDatabase(root);
    try {
        assert.equal(await recovered.ready(), true);
        assert.equal(recovered.id, created.id);
    } finally {
        await recovered.stop();
    }
});

test("future snapshot history is rejected before cutover", async (t) => {
    const root = await dataRoot(t);
    const db = await openDatabase(root);
    try {
        await db.pool.query(
            "insert into __reylo_migrations(name,sql,applied_at) values('future.sql','select 1',now())",
        );
        await assert.rejects(createBackup(db, "manual"), {
            code: "UNSUPPORTED_MIGRATION_HISTORY",
        });
        const point = (
            await db.pool.query("select id from backups where state='failed'")
        ).rows[0];
        await db.pool.query(
            "delete from __reylo_migrations where name='future.sql'",
        );
        await assert.rejects(db.restore(point.id, true), {
            code: "UNSUPPORTED_MIGRATION_HISTORY",
        });
        assert.equal(await db.ready(), true);
    } finally {
        await db.stop();
    }
});

test("an occupied retention path cannot leave a switch intent or an orphaned cluster; unknown and running stages are not reclaimed", async (t) => {
    const root = await dataRoot(t);
    const db = await openDatabase(root);
    const point = await createBackup(db, "manual");
    const keys = JSON.parse(await readPrivate(join(root, ".siddhi-pg.json")));
    const marker = JSON.parse(
        await readPrivate(join(root, ".siddhi-instance.json")),
    );
    const stage = await prepareRestore(db, keys, point.id, true);
    await db.stop();
    const retained = join(root, "pgdata.before-2");
    const link = join(root, "pgdata", "unsupported");
    await symlink("PG_VERSION", link);
    await assert.rejects(
        beginSwitch(root, {
            installationId: db.id,
            generation: 2,
            previous: marker.systemId,
            replacement: stage.systemId,
            stage: stage.stage,
        }),
        { code: "UNSUPPORTED_STORAGE_ENTRY" },
    );
    await assert.rejects(stat(join(root, ".siddhi-switch.json")), {
        code: "ENOENT",
    });
    assert.equal(
        (await stat(join(root, "pgdata", "PG_VERSION"))).mode & 0o777,
        0o600,
    );
    await unlink(link);
    const external = join(root, "private-not-managed");
    await writeFile(external, "untouched", { mode: 0o600 });
    await hardlink(external, link);
    await assert.rejects(
        beginSwitch(root, {
            installationId: db.id,
            generation: 2,
            previous: marker.systemId,
            replacement: stage.systemId,
            stage: stage.stage,
        }),
        { code: "UNSAFE_STORAGE_OWNER" },
    );
    assert.equal((await stat(external)).mode & 0o777, 0o600);
    await unlink(link);
    await mkdir(retained);
    await assert.rejects(
        beginSwitch(root, {
            installationId: db.id,
            generation: 2,
            previous: marker.systemId,
            replacement: stage.systemId,
            stage: stage.stage,
        }),
        { code: "INVALID_SWITCH" },
    );
    await assert.rejects(stat(join(root, ".siddhi-switch.json")), {
        code: "ENOENT",
    });
    const personal = join(root, ".restore-" + crypto.randomUUID());
    await mkdir(personal, { mode: 0o700 });
    const running = await reserveStage(root, db.id);
    await mkdir(stagedData(root, running));
    await writeFile(
        join(stagedData(root, running), "postmaster.pid"),
        String(process.pid),
        { mode: 0o600 },
    );
    const stale = await reserveStage(root, db.id);
    await mkdir(stagedData(root, stale));
    await writeFile(
        join(stagedData(root, stale), "postmaster.pid"),
        "2147483647\n",
        { mode: 0o600 },
    );
    const live = await openDatabase(root);
    try {
        assert.equal(await live.ready(), true);
        assert.equal(live.generation, 1);
        await assert.rejects(stat(stagedData(root, stage.stage)), {
            code: "ENOENT",
        });
        await assert.rejects(stat(stagedData(root, stale)), { code: "ENOENT" });
        for (const path of [personal, retained, stagedData(root, running)])
            assert.ok((await stat(path)).isDirectory());
    } finally {
        await live.stop();
    }
});

import {
    reconcileInterrupted,
    chargeReview,
} from "../../src/metering/recovery.ts";
import { paymentBlocked } from "../../src/metering/budgets.ts";
import { transaction } from "../../src/write.ts";
import assert from "node:assert/strict";
import {
    chmod,
    readdir,
    mkdir,
    writeFile,
    copyFile,
    readFile,
} from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createBackup } from "../../src/database/backup.ts";
import { reviewAccess } from "../../src/database/recovery-access.ts";
import { dataRoot, rootForRecovery } from "../support/database.ts";
import { openDatabase } from "../../src/database/instance.ts";
import { migrate } from "reylo";
import { migrateExisting } from "../../src/database/migrations.ts";
import { buildIdentity } from "../../src/build.ts";
import { beginSwitch } from "../../src/database/switch.ts";
import { installation, markInstalled } from "../../src/database/storage.ts";
import { launchCluster } from "../../src/database/cluster.ts";
import { initialise, connect } from "../../src/database/pool.ts";
import { readBackup } from "../../src/database/archive.ts";

// Reylo fingerprints the last migration in a deployment. Run the real
// previous release's lock in this isolated test process, not a doctored history.
async function legacyInstallation(t: TestContext) {
    const root = await rootForRecovery(t);
    const legacy = await dataRoot(t);
    const dir = join(legacy, "reylo");
    const name = "20261231123712_installation.sql";
    await mkdir(join(dir, "migrations"), { recursive: true });
    await copyFile(
        join("reylo", "migrations", name),
        join(dir, "migrations", name),
    );
    await writeFile(
        join(dir, "reylo.lock"),
        "version: 1\nschema: 3f62783b\nmigrations:\n  - name: " +
            name +
            "\n    checksum: 72e51cae\n",
    );
    await writeFile(
        join(dir, "schema.sql"),
        (await readFile("reylo/schema.sql", "utf8")).split("\n\n")[0] + "\n",
    );
    const cwd = process.cwd();
    process.chdir(legacy);
    let installationId: string;
    try {
        await assert.rejects(openDatabase(root), {
            code: "MIGRATION_ROOT_MISMATCH",
        });
        assert.deepEqual(await readdir(root), []);
        const { keys, pgdata } = await installation(root, true);
        const cluster = await launchCluster({
            pgdata,
            initialize: true,
            password: keys.admin,
        });
        try {
            await initialise(cluster.host, cluster.port, keys);
            const { pool } = connect(cluster.host, cluster.port, keys);
            try {
                assert.deepEqual(await migrate(pool), [name]);
                installationId = (
                    await pool.query(
                        "insert into installation(generation) values(7) returning id",
                    )
                ).rows[0].id;
                await markInstalled(root, installationId, cluster.systemId);
            } finally {
                await pool.end();
            }
        } finally {
            await cluster.stop();
        }
    } finally {
        process.chdir(cwd);
    }
    await mkdir(join(root, "pgdata.before-7"), { mode: 0o700 });
    return { root, installationId };
}

test("S13 计量上线前的安装从迁移备份直接恢复，以物理空流水为起点", async (t) => {
    const { root } = await legacyInstallation(t);
    let db = await openDatabase(root, "admin");
    try {
        const snapshot = await createBackup(db, "migration");
        await db.restore(snapshot.id, true);
        db = await openDatabase(root);
        assert.equal((await reviewAccess(db)).execution?.verified, true);
        assert.equal((await chargeReview(db)).sequence, 0);
        assert.equal(await transaction(db.pool, paymentBlocked, true), true);
    } finally {
        await db.stop();
    }
});

test("legacy migration waits for a verified backup, a failed attempt leaves the prior database usable", async (t) => {
    const { root, installationId } = await legacyInstallation(t);
    const backups = join(root, "backups");
    try {
        await chmod(backups, 0o500);
        await assert.rejects(openDatabase(root), { code: "MIGRATION_FAILED" });
        assert.deepEqual(await readdir(backups), []);
    } finally {
        await chmod(backups, 0o700);
    }
    const updated = await openDatabase(root);
    try {
        assert.equal(updated.id, installationId);
        assert.equal(updated.generation, 7);
        await reconcileInterrupted(updated);
        assert.equal((await chargeReview(updated)).verified, true);
        assert.equal(
            await transaction(updated.pool, paymentBlocked, true),
            false,
        );
        const inventory = JSON.parse(
            await readFile(join(root, "journal", "retained-7.json"), "utf8"),
        );
        assert.equal(inventory.installationId, installationId);
        assert.equal(inventory.generation, 7);
        assert.deepEqual(inventory.objects, []);
        const [point] = await readdir(backups);
        const saved = await readBackup(updated, point);
        assert.equal(saved.kind, "migration");
        assert.equal(saved.generation, 7);
        const log = await updated.pool.query(
            "select id,checksum from backups where state='verified' and trigger_kind='migration'",
        );
        assert.deepEqual(log.rows, [
            { id: saved.id, checksum: saved.checksum },
        ]);
        assert.equal(
            (await updated.pool.query("select from accounts")).rowCount,
            0,
        );
        assert.deepEqual(await migrate(updated.pool), []);
        assert.equal(
            (await updated.pool.query("select from document_write_fences"))
                .rowCount,
            0,
        );
    } finally {
        await updated.stop();
    }
    const first = await installation(root, false);
    assert.ok(first.updated?.backupId);
    const retry = await openDatabase(root, "update");
    try {
        assert.equal(retry.updated?.backupId, first.updated.backupId);
        assert.equal(
            (await installation(root, false)).systemId,
            first.systemId,
        );
        assert.deepEqual(await readdir(backups), [first.updated.backupId]);
    } finally {
        await retry.stop();
    }
});

test("S18 · 持久切换意图中断后续办原更新，不再次备份或丢失回执", async (t) => {
    const root = await rootForRecovery(t);
    const db = await openDatabase(root);
    const { keys, systemId } = await installation(root, false);
    const next = await migrateExisting(db, keys, false, true).finally(() =>
        db.stop(),
    );
    assert.ok(next && systemId);
    await beginSwitch(root, {
        installationId: db.id,
        generation: db.generation,
        previous: systemId,
        replacement: next.systemId,
        stage: next.stage,
        update: {
            from: 19,
            backupId: next.manifest.id,
            build: (await buildIdentity(true)).sha256,
        },
    });
    const backups = join(root, "backups");
    await chmod(backups, 0o500);
    const resumed = await openDatabase(root, "update");
    try {
        assert.equal(resumed.updated?.backupId, next.manifest.id);
        assert.equal(resumed.generation, db.generation);
        assert.deepEqual(
            (await resumed.pool.query("select id,checksum,state from backups"))
                .rows,
            [
                {
                    id: next.manifest.id,
                    checksum: next.manifest.checksum,
                    state: "verified",
                },
            ],
        );
        assert.deepEqual(
            (await readdir(root)).filter((n) => n.startsWith("pgdata.update-")),
            ["pgdata.update-" + next.stage],
        );
    } finally {
        await resumed.stop();
    }
    const retry = await openDatabase(root, "update");
    try {
        assert.equal(retry.updated?.backupId, next.manifest.id);
        assert.equal((await installation(root, false)).systemId, next.systemId);
    } finally {
        await retry.stop();
    }
    // A previous source update is not permission to reuse its receipt on a
    // different checkout. Ordinary development restarts still don't update.
    const marked = await installation(root, false);
    await markInstalled(root, db.id, next.systemId, {
        build: "f".repeat(64),
        updated: marked.updated,
    });
    const ordinary = await openDatabase(root);
    assert.equal(ordinary.updated, undefined);
    await ordinary.stop();
    await assert.rejects(openDatabase(root, "update"), {
        code: "MIGRATION_FAILED",
    });
    assert.equal((await installation(root, false)).systemId, next.systemId);
});

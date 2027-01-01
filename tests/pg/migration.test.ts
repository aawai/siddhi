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
import { test } from "node:test";
import { dataRoot } from "../support/database.ts";
import { openDatabase } from "../../src/database/instance.ts";
import { migrate } from "reylo";
import { installation, markInstalled } from "../../src/database/storage.ts";
import { launchCluster } from "../../src/database/cluster.ts";
import { initialise, connect } from "../../src/database/pool.ts";
import { readBackup } from "../../src/database/archive.ts";

// Reylo fingerprints the last migration in a deployment. Run the real
// previous release's lock in this isolated test process, not a doctored history.
test("legacy migration waits for a verified backup, a failed attempt leaves the prior database usable", async (t) => {
    const root = await dataRoot(t);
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
});

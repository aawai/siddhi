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
        const initial = await openDatabase(root);
        try {
            installationId = initial.id;
            assert.equal(
                (await initial.pool.query("select from __reylo_migrations"))
                    .rowCount,
                1,
            );
            await initial.pool.query("update installation set generation=7");
        } finally {
            await initial.stop();
        }
    } finally {
        process.chdir(cwd);
    }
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
        const [point] = await readdir(backups);
        const saved = await readBackup(updated, point);
        assert.equal(saved.kind, "migration");
        assert.equal(saved.generation, 7);
        assert.equal(
            (await updated.pool.query("select from accounts")).rowCount,
            0,
        );
        assert.equal(
            (await updated.pool.query("select from __reylo_migrations"))
                .rowCount,
            4,
        );
    } finally {
        await updated.stop();
    }
});

import { strict as assert } from "node:assert";
import { readFile, writeFile, stat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { openDatabase } from "../../src/database/instance.ts";
import { dataRoot } from "../support/database.ts";

test("an unrecognized directory is never populated, and a marker without an installation never initializes an empty database", async (t) => {
    const root = await dataRoot(t);
    await writeFile(join(root, "customer-file"), "existing");
    await assert.rejects(openDatabase(root), { code: "UNKNOWN_DIRECTORY" });
    assert.deepEqual(await readdir(root), ["customer-file"]);
    const partial = await dataRoot(t);
    await writeFile(join(partial, ".siddhi-instance.json"), "{}", {
        mode: 0o600,
    });
    await assert.rejects(openDatabase(partial), {
        code: "INVALID_INSTALLATION",
    });
    assert.deepEqual(await readdir(partial), [".siddhi-instance.json"]);
});

test("exclusive use, SQL drift refusal, identity verification and persistent restart", async (t) => {
    const root = await dataRoot(t);
    const path = join(root, ".siddhi-instance.json");
    const first = await openDatabase(root);
    try {
        assert.equal(await first.ready(), true);
        assert.equal(
            (await stat(join(root, ".siddhi-pg.json"))).mode & 0o777,
            0o600,
        );
        assert.equal((await stat(join(root, "pgdata"))).mode & 0o777, 0o700);
        await assert.rejects(openDatabase(root), { code: "ALREADY_RUNNING" });
        assert.equal(await first.ready(), true);
        await first.pool.query("update installation set generation = 2");
        assert.equal(await first.ready(), false);
    } finally {
        await first.stop();
    }
    const original = await readFile(path, "utf8");
    const metadata = JSON.parse(original);
    assert.equal(metadata.installationId, first.id);
    await writeFile(
        path,
        JSON.stringify({ ...metadata, installationId: crypto.randomUUID() }),
    );
    await assert.rejects(openDatabase(root), { code: "IDENTITY_MISMATCH" });
    await writeFile(path, original);
    const second = await openDatabase(root);
    try {
        assert.equal(second.id, first.id);
        assert.equal(second.generation, 2);
        assert.equal(await second.ready(), true);
        await second.pool.query(
            "alter table installation add column uncontrolled integer",
        );
    } finally {
        await second.stop();
    }
    await assert.rejects(openDatabase(root), { code: "MIGRATION_FAILED" });
    assert.equal(await readFile(path, "utf8"), original);
});

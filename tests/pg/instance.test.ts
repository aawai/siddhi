import { strict as assert } from "node:assert";
import { setTimeout as delay } from "node:timers/promises";
import { listen } from "../../src/server.ts";
import { rename, readFile, writeFile, stat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { openDatabase } from "../../src/database/instance.ts";
import { dataRoot } from "../support/database.ts";

test("an unrecognized directory is never populated, and a marker without an installation never initializes an empty database", async (t) => {
    const root = await dataRoot(t);
    await assert.rejects(openDatabase(root, "update"), {
        code: "UNKNOWN_DIRECTORY",
    });
    assert.deepEqual(await readdir(root), []);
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
        await assert.rejects(openDatabase(root, "update"), {
            code: "ALREADY_RUNNING",
        });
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

test("rejects a different cluster offline before changing its control files", async (t) => {
    const root = await dataRoot(t);
    const other = await dataRoot(t);
    const managed = await openDatabase(root);
    await managed.stop();
    const unrelated = await openDatabase(other);
    await unrelated.stop();
    const paths = ["global/pg_control", "postmaster.opts"];
    const unrelatedData = join(other, "pgdata");
    const prior = await Promise.all(
        paths.map((p) => readFile(join(unrelatedData, p))),
    );
    await rename(join(root, "pgdata"), join(root, "prior"));
    await rename(unrelatedData, join(root, "pgdata"));
    await assert.rejects(openDatabase(root), { code: "CLUSTER_MISMATCH" });
    for (const [i, p] of paths.entries())
        assert.deepEqual(await readFile(join(root, "pgdata", p)), prior[i]);
});

test("format mismatch fails a live readiness check and prevents restart before migration", async (t) => {
    const root = await dataRoot(t);
    const db = await openDatabase(root);
    try {
        await db.pool.query("update installation set format_version = 2");
        assert.equal(await db.ready(), false);
    } finally {
        await db.stop();
    }
    await assert.rejects(openDatabase(root), { code: "IDENTITY_MISMATCH" });
});

test(
    "blocked readiness returns 503 and the HTTP listener drains before releasing the lock",
    { timeout: 12000 },
    async (t) => {
        const root = await dataRoot(t);
        const db = await openDatabase(root);
        const server = await listen({
            ready: db.ready,
            port: 0,
            apiOnly: true,
        });
        const client = await db.pool.connect();
        try {
            await client.query(
                "begin; lock table installation in access exclusive mode",
            );
            const response = await fetch(
                "http://127.0.0.1:" + server.port + "/api/ready",
                { signal: AbortSignal.timeout(5000) },
            );
            assert.equal(response.status, 503);
            await server.stop();
        } finally {
            await client.query("rollback");
            client.release();
            await server.stop();
            await db.stop();
        }
    },
);

test("smart shutdown immediately withdraws readiness even when a pooled session remains", async (t) => {
    const root = await dataRoot(t);
    const db = await openDatabase(root);
    const client = await db.pool.connect();
    try {
        const path = join(root, "pgdata", "postmaster.pid");
        const pid = Number((await readFile(path, "utf8")).split("\n")[0]);
        assert.equal(await db.ready(), true);
        process.kill(pid, "SIGTERM");
        const deadline = performance.now() + 5000;
        while (
            (await readFile(path, "utf8")).split("\n")[7]?.trim() === "ready" &&
            performance.now() < deadline
        )
            await delay(20);
        assert.equal((await client.query("select 1 as n")).rows[0].n, 1);
        assert.equal(await db.ready(), false);
    } finally {
        client.release();
        await db.stop();
    }
});

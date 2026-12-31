import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { test } from "node:test";
import { migrate } from "reylo";
import { database } from "../support/database.ts";
import state from "../../src/database/state.sql";

test("PG 19 applies locked migrations once, checks typed SQL online and rolls back the transaction", async (t) => {
    const db = await database(t);
    const row = await state.run(db.pool);
    assert.ok(row);
    const major: number = row.pg_major;
    assert.equal(major, 19);
    assert.equal(row.id, db.id);
    assert.equal(row.id[14], "7");
    assert.equal(row.generation, 1);
    assert.equal(row.safe_mode, false);
    assert.deepEqual(await migrate(db.pool), []);
    const client = await db.pool.connect();
    try {
        await client.query("begin");
        await client.query(
            "update installation set generation = generation + 1",
        );
        assert.equal((await state.run(client))?.generation, 2);
        assert.equal((await state.run(db.pool))?.generation, 1);
        await assert.rejects(
            client.query("insert into installation default values"),
            { code: "23505" },
        );
        await client.query("rollback");
        assert.deepEqual(await state.run(client), row);
        assert.equal(
            (
                await client.query(
                    "select rolsuper from pg_roles where rolname=current_user",
                )
            ).rows[0].rolsuper,
            false,
        );
    } finally {
        client.release();
    }
    const url = new URL(
        "postgresql://siddhi@localhost:" + db.connection.port + "/siddhi",
    );
    url.password = db.connection.password;
    url.searchParams.set("host", db.connection.host);
    await promisify(execFile)(
        "node_modules/.bin/tsrs",
        ["--noEmit", "--runExternalCode"],
        {
            env: { ...process.env, REYLO_OFFLINE: "", DATABASE_URL: url.href },
            timeout: 30000,
        },
    );
});

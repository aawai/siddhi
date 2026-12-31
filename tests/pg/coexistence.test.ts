import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { Client } from "pg";
import { dataRoot } from "../support/database.ts";
import { pgBinary } from "../../src/database/runtime.ts";
import { openDatabase } from "../../src/database/instance.ts";

const exec = promisify(execFile);
test("an unrelated PostgreSQL service keeps its data and connection on the same Unix socket port number", async (t) => {
    const original = await dataRoot(t);
    const data = join(original, "unmanaged");
    const managed = await dataRoot(t);
    await exec(pgBinary("initdb"), [
        "-U",
        "witness",
        "--auth-local=trust",
        "--auth-host=reject",
        "--locale=C",
        "-D",
        data,
    ]);
    await exec(pgBinary("pg_ctl"), [
        "-D",
        data,
        "-w",
        "-l",
        join(original, "log"),
        "-o",
        "-c listen_addresses='' -k " + original + " -p 5432",
        "start",
    ]);
    try {
        const witness = new Client({
            host: original,
            port: 5432,
            database: "postgres",
            user: "witness",
            ssl: false,
        });
        await witness.connect();
        try {
            const before = (
                await witness.query(
                    "select pg_postmaster_start_time() as started, pg_backend_pid() as pid",
                )
            ).rows[0];
            await witness.query(
                "create temporary table witness as select 123 as value",
            );
            const db = await openDatabase(managed);
            try {
                assert.notEqual(db.connection.host, original);
                assert.equal(db.connection.port, 5432);
                assert.equal(await db.ready(), true);
                assert.deepEqual((await witness.query("table witness")).rows, [
                    { value: 123 },
                ]);
                t.diagnostic(
                    JSON.stringify({
                        other: { data, socket: original, port: 5432 },
                        managed: {
                            data: join(managed, "pgdata"),
                            socket: db.connection.host,
                            port: db.connection.port,
                        },
                    }),
                );
            } finally {
                await db.stop();
            }
            assert.deepEqual(
                (
                    await witness.query(
                        "select pg_postmaster_start_time() as started, pg_backend_pid() as pid",
                    )
                ).rows[0],
                before,
            );
            assert.deepEqual((await witness.query("table witness")).rows, [
                { value: 123 },
            ]);
        } finally {
            await witness.end();
        }
    } finally {
        await exec(pgBinary("pg_ctl"), [
            "-D",
            data,
            "-w",
            "-m",
            "fast",
            "stop",
        ]);
    }
});

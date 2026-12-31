import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "pg";
import { pgBinary } from "../../src/database/runtime.ts";

const exec = promisify(execFile);
export async function withWitness(
    original: string,
    run: (verify: () => Promise<void>) => Promise<void>,
) {
    const data = join(original, "unmanaged");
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
            async function verify() {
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
            }
            await run(verify);
            await verify();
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
}

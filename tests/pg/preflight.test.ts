import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
    cp,
    mkdir,
    rename,
    readdir,
    symlink,
    writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { once } from "node:events";
import { promisify } from "node:util";
import { test } from "node:test";
import { dataRoot } from "../support/database.ts";

const run = promisify(execFile);
test("a missing runtime never claims the root and a corrected install can use it", async (t) => {
    const fixture = await dataRoot(t);
    const data = join(fixture, "empty");
    await mkdir(data, { mode: 0o700 });
    await symlink(resolve("shared"), join(fixture, "shared"));
    await cp("src", join(fixture, "src"), {
        recursive: true,
    });
    await symlink(resolve("node_modules"), join(fixture, "node_modules"));
    await symlink(resolve("reylo"), join(fixture, "reylo"));
    await writeFile(join(fixture, "package.json"), '{"type":"module"}');
    await writeFile(
        join(fixture, "entry.mts"),
        'import {openDatabase} from "./src/database/instance.ts"; try {const db=await openDatabase(); console.log(await db.ready()); await db.stop()} catch(e) { console.log(e.code); }',
    );
    const start = () =>
        run(
            process.execPath,
            [
                "--import",
                "./scripts/offline.ts",
                "--import",
                "reylo/register",
                join(fixture, "entry.mts"),
            ],
            {
                env: {
                    ...process.env,
                    PGOPTIONS: "-c default_transaction_read_only=on",
                    SIDDHI_DATA: data,
                },
            },
        );
    assert.equal((await start()).stdout.trim(), "PG_RUNTIME_UNAVAILABLE");
    assert.deepEqual(await readdir(data), []);
    const runtime = join(fixture, ".runtime", "pg19");
    await cp(resolve(".runtime", "pg19"), runtime, {
        recursive: true,
        verbatimSymlinks: true,
    });
    const catalog = join(runtime, "share", "postgres.bki");
    await rename(catalog, catalog + ".missing");
    assert.equal((await start()).stdout.trim(), "PG_RUNTIME_UNAVAILABLE");
    assert.deepEqual(await readdir(data), []);
    await rename(catalog + ".missing", catalog);
    assert.equal((await start()).stdout.trim(), "true");
});

test("offline registration ignores inherited analysis URLs and private project overrides", async (t) => {
    const root = await dataRoot(t);
    let connections = 0;
    const witness = createServer((socket) => {
        connections++;
        socket.destroy();
    });
    witness.listen(0, "127.0.0.1");
    await once(witness, "listening");
    t.after(() => {
        witness.close();
    });
    const address = witness.address();
    assert.ok(address && typeof address !== "string");
    const url = "postgresql://127.0.0.1:" + address.port + "/probe";
    const result = await run(
        process.execPath,
        [
            "--import",
            "./scripts/offline.ts",
            "--import",
            "reylo/register",
            "src/database/state.sql",
        ],
        {
            env: {
                ...process.env,
                DATABASE_URL: url,
                REYLO_ANALYSIS_URL: url,
                REYLO_CONFIG: join(root, "absent.yaml"),
            },
            timeout: 12000,
        },
    );
    assert.equal(result.stdout, "");
    assert.equal(connections, 0);
});

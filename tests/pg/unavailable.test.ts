import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { monitorDiskSpace } from "../../src/database/diagnostics.ts";
import { dataRoot } from "../support/database.ts";

for (const [fault, code] of [
    ["unknown", "UNKNOWN_DIRECTORY"],
    ["disk", "ENOSPC"],
    ["admin", "57P01"],
] as const) {
    test(
        "failed startup: " +
            fault +
            " leaves only liveness and a sanitized diagnosis",
        { timeout: 15000 },
        async (t) => {
            const root = await dataRoot(t);
            if (fault === "unknown")
                await writeFile(join(root, "private-user-data"), "do not emit");
            const proc = spawn(
                process.execPath,
                [
                    "--import",
                    "./scripts/offline.ts",
                    "--import",
                    "reylo/register",
                    "--import",
                    "./tests/pg/startup-faults.ts",
                    "src/main.ts",
                    "--api-only",
                ],
                {
                    env: {
                        ...process.env,
                        SIDDHI_FAULT: fault,
                        SIDDHI_DATA: root,
                        HOST: "127.0.0.1",
                        PORT: "0",
                    },
                    stdio: ["ignore", "pipe", "pipe"],
                },
            );
            const exit = once(proc, "exit");
            t.after(() => {
                if (proc.exitCode === null) proc.kill();
            });
            const diagnostics = createInterface({ input: proc.stderr });
            const log = diagnostics[Symbol.asyncIterator]();
            const stdout = createInterface({ input: proc.stdout });
            const [line] = await once(stdout, "line");
            const origin = "http://127.0.0.1:" + JSON.parse(line).port;
            let seen = false;
            for await (const record of log) {
                if (!record.startsWith("{")) continue;
                const error = JSON.parse(record);
                if (error.event !== "startup_failed") continue;
                assert.equal(error.code, code);
                assert(!record.includes(root));
                seen = true;
                break;
            }
            assert.equal(seen, true);
            assert.equal((await fetch(origin + "/api/health")).status, 200);
            const ready = await fetch(origin + "/api/ready");
            assert.equal(ready.status, 503);
            assert.deepEqual(await ready.json(), { status: "unavailable" });
            const write = await fetch(origin + "/api/v1/items", {
                method: "POST",
            });
            assert.equal(write.status, 503);
            assert.doesNotMatch(
                await write.text(),
                /UNKNOWN_DIRECTORY|ENOSPC|57P01|private-user-data/,
            );
            proc.kill("SIGTERM");
            assert.equal((await exit)[0], 1);
        },
    );
}

test("the supervisor recognizes ENOSPC from a failing process without retaining its stderr", async () => {
    const child = spawn(
        "/usr/bin/dd",
        ["if=/dev/zero", "of=/dev/full", "count=1"],
        { env: { LC_ALL: "C" }, stdio: ["ignore", "ignore", "pipe"] },
    );
    const full = monitorDiskSpace(child.stderr);
    assert.notEqual((await once(child, "close"))[0], 0);
    assert.equal(full(), true);
});

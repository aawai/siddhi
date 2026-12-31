import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { errorCode } from "../../src/database/storage.ts";
import { dataRoot } from "../support/database.ts";

test(
    "a failed startup leaves a live but unavailable service with a sanitized admin diagnosis",
    { timeout: 15000 },
    async (t) => {
        const root = await dataRoot(t);
        await writeFile(join(root, "private-user-data"), "do not emit");
        const proc = spawn(
            process.execPath,
            [
                "--import",
                "./scripts/offline.ts",
                "--import",
                "reylo/register",
                "src/main.ts",
                "--api-only",
            ],
            {
                env: {
                    ...process.env,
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
        const stdout = createInterface({ input: proc.stdout });
        const [line] = await once(stdout, "line");
        const origin = "http://127.0.0.1:" + JSON.parse(line).port;
        for await (const record of diagnostics) {
            if (!record.startsWith("{")) continue;
            const error = JSON.parse(record);
            assert.equal(error.event, "startup_failed");
            assert.equal(error.code, "UNKNOWN_DIRECTORY");
            assert(!record.includes(root));
            break;
        }
        const health = await fetch(origin + "/api/health");
        assert.equal(health.status, 200);
        const ready = await fetch(origin + "/api/ready");
        assert.equal(ready.status, 503);
        assert.deepEqual(await ready.json(), { status: "unavailable" });
        const write = await fetch(origin + "/api/v1/items", { method: "POST" });
        assert.equal(write.status, 503);
        assert.doesNotMatch(
            await write.text(),
            /UNKNOWN_DIRECTORY|private-user-data/,
        );
        proc.kill("SIGTERM");
        assert.equal((await exit)[0], 1);
    },
);

test("Linux device-full errors retain ENOSPC for operators without exposing the target", async () => {
    const full = await open("/dev/full", "w");
    try {
        await assert.rejects(
            full.write("test"),
            (error) => errorCode(error) === "ENOSPC",
        );
    } finally {
        await full.close();
    }
});

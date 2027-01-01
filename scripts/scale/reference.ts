import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { limits, timeoutMs } from "./client.ts";
import { actors } from "./dataset.ts";

export const parameters = {
    vcpus: 4,
    memoryBytes: 8 * 1024 ** 3,
    maxRttMs: 2,
    rttCount: 20,
    warmMs: 60000,
    rounds: 3,
    sessions: actors.length,
    iterations: 100,
    p95Rank: 950,
    timeoutMs,
    limitsMs: limits,
    bytes: 500_000_000,
    periodMs: 100,
    baselineMs: 30_000,
    limitBytes: 128 * 1024 ** 2,
};

export async function requireReference() {
    const reference = JSON.parse(
        await readFile(join(process.env.S19_OUTPUT!, "reference.json"), "utf8"),
    );
    assert(
        reference.accepted === true &&
            reference.mode === "formal" &&
            reference.sha === process.env.S19_SHA,
    );
    assert.equal(
        reference.group,
        (await readFile("/proc/self/cgroup", "utf8")).trim(),
    );
    assert.deepEqual(reference.parameters, parameters);
}

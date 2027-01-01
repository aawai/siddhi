import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
    createReadStream,
    readFileSync,
    readdirSync,
    writeSync,
} from "node:fs";
import { open, unlink } from "node:fs/promises";
import { cpus, release, totalmem } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connectNode } from "./client.ts";

const [
    report,
    root,
    credential,
    supervisor,
    selected,
    capabilities,
    environment,
] = process.argv.slice(2);
const server = process.ppid;
const bytes = 500_000_000,
    periodMs = 100,
    baselineMs = 30_000,
    limitBytes = 128 * 1024 ** 2;
const output = await open(report, "wx", 0o600);
function record(data: unknown) {
    writeSync(output.fd, JSON.stringify(data) + "\n");
}

function rss() {
    const processes: Record<string, number> = {};
    const queue = [server];
    let total = 0;
    for (const pid of queue) {
        const dir = `/proc/${pid}`;
        try {
            const status = readFileSync(dir + "/status", "utf8");
            if (/^State:\s+Z/m.test(status) && pid !== server) continue;
            const match = /^VmRSS:\s+(\d+) kB/m.exec(status);
            assert.ok(match, "无法读取应用进程 RSS");
            const memory = Number(match[1]) * 1024;
            processes[pid] = memory;
            total += memory;
            for (const task of readdirSync(dir + "/task")) {
                let children;
                try {
                    children = readFileSync(
                        `${dir}/task/${task}/children`,
                        "utf8",
                    );
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code === "ENOENT")
                        continue;
                    throw error;
                }
                for (const child of children.split(" ")) {
                    const id = Number(child);
                    if (
                        id &&
                        id !== process.pid &&
                        id !== Number(supervisor) &&
                        !queue.includes(id)
                    )
                        queue.push(id);
                }
            }
        } catch (error) {
            if (
                pid === server ||
                (error as NodeJS.ErrnoException).code !== "ENOENT"
            )
                throw error;
        }
    }
    return { processes, total };
}

let passed = true;
async function measure<T extends { digest: string | null; bytes: number }>(
    round: number,
    direction: "upload" | "download",
    expected: string,
    transfer: () => Promise<T>,
) {
    const baseline: number[] = [];
    let peak = 0;
    const begin = performance.now();
    let worstLateness = 0;
    function sample(phase: "idle" | "transfer" | "finish", due: number) {
        const at = performance.now();
        const memory = rss();
        record({ kind: "sample", round, direction, phase, due, at, ...memory });
        worstLateness = Math.max(worstLateness, at - due);
        if (phase === "idle") baseline.push(memory.total);
        else peak = Math.max(peak, memory.total);
    }
    for (let elapsed = 0; elapsed < baselineMs; elapsed += periodMs) {
        const due = begin + elapsed;
        if (elapsed)
            await delay(Math.max(1, Math.ceil(due - performance.now())));
        sample("idle", due);
    }
    await delay(Math.max(1, Math.ceil(begin + baselineMs - performance.now())));
    const start = performance.now();
    let timer: NodeJS.Timeout | undefined;
    let next = start;
    function tick() {
        sample("transfer", next);
        next += periodMs;
        timer = setTimeout(
            tick,
            Math.max(1, Math.ceil(next - performance.now())),
        );
    }
    tick();
    let result: T;
    try {
        result = await transfer();
    } finally {
        clearTimeout(timer);
    }
    const end = performance.now();
    sample("finish", end);
    baseline.sort((a, b) => a - b);
    const middle = baseline.length / 2;
    const median = (baseline[middle - 1] + baseline[middle]) / 2;
    const delta = peak - median;
    const checksum = result.digest === expected && result.bytes === bytes;
    const withinLimit = delta <= limitBytes;
    const valid = worstLateness < periodMs && end < next + periodMs;
    const ok = valid && withinLimit && checksum;
    const summary = {
        kind: "round",
        round,
        direction,
        begin,
        start,
        end,
        median,
        peak,
        delta,
        expected,
        digest: result.digest,
        bytes: result.bytes,
        checksum,
        worstLateness,
        valid,
        withinLimit,
        ok,
    };
    record(summary);
    console.log(JSON.stringify(summary));
    passed &&= ok;
    return result;
}

try {
    record({
        kind: "environment",
        ...JSON.parse(environment),
        timestamp: new Date().toISOString(),
        platform: process.platform,
        arch: process.arch,
        kernel: release(),
        node: process.version,
        cpu: cpus()[0].model,
        memory: totalmem(),
        server,
        excluded: [process.pid, Number(supervisor)],
        clock: "performance.now (ms)",
        periodMs,
        baselineMs,
        bytes,
        limitBytes,
    });
    const node = await connectNode(credential);
    const { actions } = await node.poll({
        capabilities: JSON.parse(capabilities),
        active: [],
    });
    const action = actions.find((a) => a.actionId === selected);
    assert.ok(action);
    const { actionId, runId, generation, authGeneration } = action;
    const { lease } = await node.claim({
        actionId,
        runId,
        generation,
        authGeneration,
        operationId: randomUUID(),
    });
    const source = join(root, "500MB.bin"),
        target = join(root, "download.bin");
    for (let round = 1; round <= 3; round++) {
        // Distinct deterministic content prevents subsequent rounds from
        // silently exercising only object deduplication.
        const hash = createHash("sha256");
        const file = await open(source, "w", 0o600);
        try {
            const block = Buffer.alloc(1_000_000, round);
            for (let offset = 0; offset < bytes; offset += block.length) {
                block.writeUInt32LE(offset);
                hash.update(block);
                await file.writeFile(block);
            }
            await file.sync();
        } finally {
            await file.close();
        }
        const expected = hash.digest("hex");
        await node.renew(lease);
        const fileInfo = await measure(round, "upload", expected, () =>
            node.upload(lease, source, randomUUID()),
        );
        await node.renew(lease);
        await measure(round, "download", expected, () =>
            node.download(lease, fileInfo.id, target),
        );
        // Independent receiver-side check, outside the RSS timing window.
        const receiver = createHash("sha256");
        let received = 0;
        for await (const chunk of createReadStream(target)) {
            receiver.update(chunk);
            received += chunk.length;
        }
        const actual = receiver.digest("hex");
        record({ kind: "received", round, bytes: received, digest: actual });
        assert.equal(received, bytes);
        assert.equal(actual, expected);
        await unlink(target);
    }
    record({ kind: "result", passed });
    if (!passed) process.exitCode = 1;
} finally {
    await output.close();
}

import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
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
import { bridge, isolated } from "../scale/isolation.ts";
import { connectNode, TransferMismatch } from "./client.ts";

const [
    serverPid,
    port,
    report,
    root,
    credential,
    supervisor,
    selected,
    capabilities,
    environment,
] = process.argv.slice(2);
const server = Number(serverPid);
const metadata = JSON.parse(environment);
const { smoke, parameters } = metadata;
const bytes = smoke ? 4_000_000 : parameters.bytes,
    periodMs = Number(parameters.periodMs),
    baselineMs = smoke ? 1000 : parameters.baselineMs,
    limitBytes = parameters.limitBytes;
const rounds = smoke ? 1 : parameters.rounds;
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
let phase:
    | {
          operation:
              | "prepare"
              | "renew"
              | "reconnect"
              | "cleanup"
              | "measure"
              | "interrupt"
              | "resume"
              | "replay"
              | "received";
          direction: "upload" | "download";
          round: number;
          offset?: number;
          expectedOffset?: number;
      }
    | undefined;
async function measure<T extends { digest: string | null; bytes: number }>(
    round: number,
    direction: "upload" | "download",
    expected: string,
    transfer: () => Promise<T>,
) {
    phase = { operation: "measure", direction, round };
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
    // Keep a single cadence: a delayed handover from the idle window must
    // count as lateness, not silently reset the sampling clock.
    let next = begin + baselineMs;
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
    sample("finish", Math.min(end, next));
    baseline.sort((a, b) => a - b);
    const middle = baseline.length / 2;
    const median = (baseline[middle - 1] + baseline[middle]) / 2;
    const delta = peak - median;
    const checksum = result.digest === expected && result.bytes === bytes;
    const withinLimit = delta <= limitBytes;
    const valid = worstLateness < periodMs;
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

const close = isolated ? await bridge(Number(port), true) : undefined;
try {
    record({
        kind: "environment",
        ...metadata,
        rounds,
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
    for (let round = 1; round <= rounds + 1; round++) {
        phase = { operation: "prepare", round, direction: "upload" };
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
        phase = { operation: "renew", round, direction: "upload" };
        await node.renew(lease);
        if (round > rounds) {
            // Separate content and operation, never included in RSS statistics.
            const operation = randomUUID();
            phase = { operation: "interrupt", direction: "upload", round };
            const upload = new AbortController();
            let uploaded = 0;
            await assert.rejects(
                node.upload(lease, source, operation, {
                    signal: upload.signal,
                    progress(n) {
                        if (n > 0) {
                            uploaded = n;
                            upload.abort();
                        }
                    },
                }),
                { name: "AbortError" },
            );
            record({
                kind: "interruption",
                direction: "upload",
                uploaded,
                bytes,
                expected,
            });
            assert(uploaded > 0 && uploaded < bytes);
            phase = { operation: "reconnect", round, direction: "upload" };
            const fresh = await connectNode(credential);
            const uploading = (phase = {
                operation: "resume",
                direction: "upload",
                round,
                expectedOffset: uploaded,
                offset: undefined as number | undefined,
            });
            const info = await fresh.upload(lease, source, operation, {
                progress(n) {
                    uploading.offset ??= n;
                },
            });
            record({
                kind: "resume",
                direction: "upload",
                resumedUpload: uploading.offset,
                digest: info.digest,
                bytes: info.bytes,
                offsetOK: uploading.offset === uploaded,
                digestOK: info.digest === expected,
                bytesOK: info.bytes === bytes,
            });
            assert.equal(uploading.offset, uploaded);
            assert.equal(info.digest, expected);
            assert.equal(info.bytes, bytes);
            phase = { operation: "replay", direction: "upload", round };
            const replay = await fresh.upload(lease, source, operation);
            const replaySame = isDeepStrictEqual(replay, info);
            record({
                kind: "replay",
                direction: "upload",
                replaySame,
                idSame: replay.id === info.id,
                digest: replay.digest,
                bytes: replay.bytes,
            });
            assert(replaySame);
            phase = { operation: "interrupt", direction: "download", round };
            const download = new AbortController();
            let downloaded = 0;
            await assert.rejects(
                fresh.download(lease, info.id, target, {
                    signal: download.signal,
                    progress(n) {
                        if (n > 0) {
                            downloaded = n;
                            download.abort();
                        }
                    },
                }),
                { name: "AbortError" },
            );
            record({
                kind: "interruption",
                direction: "download",
                downloaded,
                bytes,
                expected,
            });
            assert(downloaded > 0 && downloaded < bytes);
            const downloading = (phase = {
                operation: "resume",
                direction: "download",
                round,
                expectedOffset: downloaded,
                offset: undefined as number | undefined,
            });
            const receipt = await node.download(lease, info.id, target, {
                progress(n) {
                    downloading.offset ??= n;
                },
            });
            record({
                kind: "resume",
                direction: "download",
                resumedDownload: downloading.offset,
                digest: receipt.digest,
                bytes: receipt.bytes,
                offsetOK: downloading.offset === downloaded,
                digestOK: receipt.digest === expected,
                bytesOK: receipt.bytes === bytes,
            });
            assert.equal(downloading.offset, downloaded);
            assert.equal(receipt.digest, expected);
            assert.equal(receipt.bytes, bytes);
        } else {
            const fileInfo = await measure(round, "upload", expected, () =>
                node.upload(lease, source, randomUUID()),
            );
            phase = { operation: "renew", round, direction: "download" };
            await node.renew(lease);
            await measure(round, "download", expected, () =>
                node.download(lease, fileInfo.id, target),
            );
        }
        // Independent receiver-side check, outside the RSS timing window.
        phase = { operation: "received", direction: "download", round };
        const receiver = createHash("sha256");
        let received = 0;
        for await (const chunk of createReadStream(target)) {
            receiver.update(chunk);
            received += chunk.length;
        }
        const actual = receiver.digest("hex");
        record({
            kind: "received",
            resumed: round > rounds,
            round,
            bytes: received,
            digest: actual,
        });
        assert.equal(received, bytes);
        assert.equal(actual, expected);
        phase = { operation: "cleanup", round, direction: "download" };
        await unlink(target);
        phase = undefined;
    }
    record({ kind: "measurements", passed });
    if (!passed) process.exitCode = 1;
} catch (error) {
    record({
        kind: "failure",
        phase,
        mismatch:
            error instanceof TransferMismatch
                ? {
                      expected: error.expected,
                      observed: error.observed,
                      digestOK: error.expected.digest === error.observed.digest,
                      bytesOK: error.expected.bytes === error.observed.bytes,
                  }
                : undefined,
        passed: false,
        reason:
            error instanceof assert.AssertionError
                ? "incorrect result"
                : "transfer failed",
    });
    process.exitCode = 1;
} finally {
    close?.();
    await output.close();
}

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
    mkdir,
    mkdtemp,
    readdir,
    realpath,
    rm,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
    limits,
    login,
    sampler,
    timeoutMs,
    type Metric,
    type Sample,
} from "./client.ts";
import { actors, initialize } from "./dataset.ts";
import { environment, serve } from "./service.ts";

const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        only: { type: "string" },
        smoke: { type: "boolean", default: false },
    },
});
assert(
    positionals.length === 1 && positionals[0],
    `run.ts <empty output directory> [--only=${Object.keys(limits).join(",")}] [--smoke]`,
);
const selected = values.only?.split(",") ?? Object.keys(limits);
assert(
    selected.every((m) => Object.hasOwn(limits, m)) &&
        new Set(selected).size === selected.length,
    "invalid or repeated --only metric",
);
// Keep reads ahead of mutations even when --only is supplied in reverse.
const metrics = (Object.keys(limits) as Metric[]).filter((m) =>
    selected.includes(m),
);
const smoke = values.smoke;
const warmMs = smoke ? 1000 : 60000;
const iterations = smoke ? 1 : 100;
const rounds = smoke ? 1 : 3;
const mode = smoke ? "SMOKE-NOT-A-BASELINE" : "M2-05-S19-initial";
const output = resolve(positionals[0]);
await mkdir(output, { recursive: true });
assert.equal((await readdir(output)).length, 0, "refusing to mix results");
async function record(name: string, data: object) {
    await writeFile(
        join(output, name + ".json"),
        JSON.stringify({ mode, ...data }, null, 2) + "\n",
        { flag: "wx" },
    );
}
const tmp = await realpath(tmpdir());
const root = await mkdtemp(
    join(
        tmp.startsWith("/var/tmp/") || tmp === "/var/tmp" ? tmp : "/var/tmp",
        "s19-",
    ),
);
const directory = join(root, "installation");
const shutdown = new AbortController();
const { signal } = shutdown;
for (const s of ["SIGTERM", "SIGINT"] as const)
    process.on(s, () => shutdown.abort(new Error(s)));

function summary(samples: Sample[]) {
    const failures = samples.filter((x) => !x.ok).length;
    return {
        count: samples.length,
        failures,
        failureRate: failures / samples.length,
    };
}

async function run() {
    const started = new Date().toISOString();
    const host = await environment(root);
    const password = randomBytes(32).toString("hex");
    const dataset = await initialize(directory, password);
    // First boot rebuilds missing search entries. Pre-authenticate once, then
    // restart on a fresh ephemeral port for each metric, without HTTP probes.
    const sessions = await serve(directory, signal, (origin) =>
        login(origin, password, dataset.epoch, signal),
    );
    await record("environment", {
        started,
        host,
        dataset,
        metrics,
        limitsMs: limits,
        timeoutMs,
        warmMs,
        rounds,
        sessions: sessions.length,
        iterations,
        p95Rank: smoke ? null : 950,
        timing: "monotonic ms; HTTP fetch through complete body; save read-back excluded; notify successful comment receipt to matching inbox mention after online SSE invalidation (receiver = (actor + 1) % 10)",
        warmup: "one concurrent batch per 5 s maximum; no pause between measured requests; one restart and warmup per metric",
    });
    let ok = true;
    for (const metric of metrics) {
        await serve(directory, signal, async (origin, serverCPUs) => {
            const measure = sampler(metric, origin, sessions, signal);
            const cold = await measure(0, 0);
            await record(metric + "-cold", { metric, serverCPUs, cold });
            const begin = performance.now();
            const warm: Sample[] = [];
            let batch = 0;
            do {
                const next = performance.now() + 5000;
                warm.push(
                    ...(await Promise.all(
                        actors.map((i) => measure(i, batch)),
                    )),
                );
                batch++;
                await sleep(
                    Math.max(
                        0,
                        Math.ceil(
                            Math.min(next, begin + warmMs) - performance.now(),
                        ),
                    ),
                    undefined,
                    { signal },
                );
            } while (performance.now() - begin < warmMs);
            const warmup = {
                elapsedMs: performance.now() - begin,
                ...summary(warm),
            };
            await record(metric + "-warmup", {
                metric,
                ...warmup,
                samples: warm,
            });
            if (!cold.ok || warmup.failures) ok = false;
            for (let round = 1; round <= rounds; round++) {
                const roundStart = performance.now();
                const samples = (
                    await Promise.all(
                        actors.map(async (actor) => {
                            const rows: Sample[] = [];
                            for (let n = 0; n < iterations; n++)
                                rows.push(await measure(actor, n));
                            return rows;
                        }),
                    )
                ).flat();
                const elapsedMs = performance.now() - roundStart;
                const totals = summary(samples);
                assert.equal(samples.length, actors.length * iterations);
                const p95Ms = smoke
                    ? null
                    : samples.map((s) => s.ms).sort((a, b) => a - b)[949];
                const meetsLimit =
                    p95Ms === null
                        ? null
                        : totals.failures === 0 && p95Ms <= limits[metric];
                const result = {
                    mode,
                    metric,
                    round,
                    elapsedMs,
                    ...totals,
                    p95Ms,
                    limitMs: limits[metric],
                    meetsLimit,
                };
                if (totals.failures || meetsLimit === false) ok = false;
                await record(metric + "-" + round, { ...result, samples });
                console.info(JSON.stringify(result));
            }
        });
    }
    await record("summary", {
        started,
        finished: new Date().toISOString(),
        metrics,
        completeSelection: metrics.length === Object.keys(limits).length,
        allSelectedPass: smoke ? null : ok,
        smokeOK: smoke ? ok : null,
    });
    if (!ok) process.exitCode = 1;
}
try {
    await run();
} finally {
    await rm(root, { recursive: true, force: true });
}

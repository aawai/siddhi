import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { limits, login, timeoutMs, type Metric } from "./client.ts";
import { initialize } from "./dataset.ts";
import { dispatch, formal, isolated } from "./isolation.ts";
import { record, sample } from "./measure.ts";
import { parameters, requireReference } from "./reference.ts";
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
process.umask(0o077);
const smoke = values.smoke || process.env.S19_MODE === "smoke";
if (formal) {
    assert(!smoke && !values.only && !process.env.S19_SERVER_CPUS);
    await requireReference();
}
const warmMs = smoke ? 1000 : parameters.warmMs;
const iterations = smoke ? 1 : parameters.iterations;
const rounds = smoke ? 1 : parameters.rounds;
const mode = smoke
    ? "SMOKE-NOT-A-BASELINE"
    : formal
      ? "M4-04-S19-formal"
      : "M2-05-S19-initial";
const output = resolve(positionals[0]);
await mkdir(output, { recursive: true, mode: 0o700 });
assert.equal((await readdir(output)).length, 0, "refusing to mix results");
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
    await record(output, mode, "environment", {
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
        timing: "monotonic ms; HTTP fetch through complete body; save read-back excluded; notify firstRequestMs includes initial inbox GET through complete response; ms from successful comment receipt to matching inbox mention after online SSE invalidation (receiver = (actor + 1) % 10)",
        warmup: "one concurrent batch per 5 s maximum; no pause between measured requests; one restart and warmup per metric",
    });
    let ok = true;
    for (const metric of metrics) {
        await serve(directory, signal, async (origin, serverCPUs) => {
            const input = {
                metric,
                origin,
                sessions,
                serverCPUs,
                output,
                mode,
                smoke,
                warmMs,
                rounds,
                iterations,
            };
            const passed = isolated
                ? await dispatch({ kind: "metric", input })
                : await sample(input, signal);
            if (!passed) ok = false;
        });
    }
    await record(output, mode, "summary", {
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

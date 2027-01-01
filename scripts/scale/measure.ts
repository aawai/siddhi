import { writeSync } from "node:fs";
import { open, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { limits, sampler, type Metric, type Sample } from "./client.ts";
import { actors } from "./dataset.ts";

export async function record(
    output: string,
    mode: string,
    name: string,
    data: object,
) {
    await writeFile(
        join(output, name + ".json"),
        JSON.stringify({ mode, ...data }, null, 2) + "\n",
        { flag: "wx", mode: 0o600 },
    );
}
function summary(samples: Sample[]) {
    const failures = samples.filter((x) => !x.ok).length;
    return {
        count: samples.length,
        failures,
        failureRate: samples.length ? failures / samples.length : null,
    };
}
export async function sample(
    input: {
        metric: Metric;
        origin: string;
        sessions: Parameters<typeof sampler>[2];
        serverCPUs?: string;
        output: string;
        mode: string;
        smoke: boolean;
        warmMs: number;
        rounds: number;
        iterations: number;
    },
    signal: AbortSignal,
) {
    const {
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
    } = input;
    // This cutoff applies only to a metric that has ALREADY failed, e.g.
    // persistent missed notifications. Successful samples are never dropped
    // for being slow: only the frozen per-round percentile decides that.
    const failureDeadline = performance.now() + 8 * 60_000;
    const measure = sampler(metric, origin, sessions, signal);
    const cold = await measure(0, 0);
    await record(output, mode, metric + "-cold", { metric, serverCPUs, cold });
    const begin = performance.now();
    const warm: Sample[] = [];
    let batch = 0;
    do {
        const next = performance.now() + 5000;
        warm.push(...(await Promise.all(actors.map((i) => measure(i, batch)))));
        batch++;
        await sleep(
            Math.max(
                0,
                Math.ceil(Math.min(next, begin + warmMs) - performance.now()),
            ),
            undefined,
            { signal },
        );
    } while (performance.now() - begin < warmMs);
    const warmup = { elapsedMs: performance.now() - begin, ...summary(warm) };
    await record(output, mode, metric + "-warmup", {
        metric,
        ...warmup,
        samples: warm,
    });
    let ok = cold.ok && !warmup.failures;
    for (let round = 1; round <= rounds; round++) {
        const roundStart = performance.now();
        const progress = join(output, metric + "-" + round + "-pending.jsonl");
        const file = await open(progress, "wx", 0o600);
        const samples: Sample[] = [];
        try {
            // A single client owns this descriptor. Append after timing the
            // response, retaining completed requests even on a forced stop.
            await Promise.all(
                actors.map(async (actor) => {
                    for (
                        let n = 0;
                        n < iterations &&
                        (ok || performance.now() < failureDeadline);
                        n++
                    ) {
                        const row = await measure(actor, n);
                        if (!row.ok) ok = false;
                        samples.push(row);
                        writeSync(
                            file.fd,
                            JSON.stringify({ mode, metric, round, ...row }) +
                                "\n",
                        );
                    }
                }),
            );
        } finally {
            await file.close();
        }
        const elapsedMs = performance.now() - roundStart;
        const totals = summary(samples);
        const missing = actors.length * iterations - samples.length;
        const p95Ms =
            smoke || missing > 0
                ? null
                : samples.map((s) => s.ms).sort((a, b) => a - b)[949];
        const meetsLimit =
            missing > 0
                ? false
                : p95Ms === null
                  ? null
                  : totals.failures === 0 && p95Ms <= limits[metric];
        const result = {
            mode,
            metric,
            round,
            elapsedMs,
            ...totals,
            missing,
            stopped: missing ? "failed_metric_deadline" : undefined,
            p95Ms,
            limitMs: limits[metric],
            meetsLimit,
        };
        if (totals.failures || meetsLimit === false) ok = false;
        await record(output, mode, metric + "-" + round, {
            ...result,
            samples,
        });
        await unlink(progress);
        console.info(JSON.stringify(result));
    }
    return ok;
}

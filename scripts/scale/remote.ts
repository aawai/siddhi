import { readFile, readlink, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { endpoint, isolated, type Job } from "./isolation.ts";
import { sample } from "./measure.ts";

assert(isolated);
process.umask(0o077);
await writeFile(
    join(tmpdir(), "client.json"),
    JSON.stringify({
        pid: process.pid,
        netns: await readlink("/proc/self/ns/net"),
        group: (await readFile("/proc/self/cgroup", "utf8")).trim(),
        available: availableParallelism(),
        cpuSet: (await readFile("/proc/self/status", "utf8")).match(
            /^Cpus_allowed_list:\s*(.*)$/m,
        )?.[1],
    }),
    { flag: "wx", mode: 0o600 },
);
async function execute(job: Job) {
    if (job.kind === "metric")
        return sample(
            job.input as Parameters<typeof sample>[0],
            new AbortController().signal,
        );
    assert.equal(job.kind, "transfer");
    const child = fork(
        new URL("../private-node/sample-worker.ts", import.meta.url),
        job.args,
        { execArgv: [] },
    );
    const [code] = await once(child, "exit");
    return code === 0;
}
createServer({ allowHalfOpen: true }, async (socket) => {
    try {
        // The client half-closes after sending the job. A socket async iterator
        // destroys the other half at EOF on Node 26, before the work can reply.
        let body = "";
        socket.setEncoding("utf8").on("data", (chunk) => {
            body += chunk;
        });
        await once(socket, "end");
        socket.end((await execute(JSON.parse(body))) ? "pass" : "fail");
    } catch {
        // Never print a failed command or parsed request; it contains cookies.
        socket.end("fail");
    }
}).listen(endpoint);

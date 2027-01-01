import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { hash } from "node:crypto";
import { once } from "node:events";
import { stat, readdir, readFile, realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createInterface } from "node:readline";
import { browserClient } from "../support/identity.ts";

const env = { PATH: "/usr/bin:/bin", LC_ALL: "C" };

// Use the published entry point rather than a test API for pre-update
// availability and post-write recovery. Never log the process environment.
export async function runPackage<T>(
    root: string,
    pkg: string,
    work: (owner: ReturnType<typeof browserClient>) => Promise<T>,
    kill = false,
) {
    const proc = spawn(join(pkg, "start"), [], {
        env: { ...env, PORT: "0", SIDDHI_DATA: root },
        stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = once(proc, "close");
    let startup = "未就绪";
    let deadlineReached = false;
    let completed = false;
    createInterface({ input: proc.stderr }).on("line", (line) => {
        if (!line.startsWith('{"event":"startup_failed"')) return;
        const { code, cause } = JSON.parse(line);
        const safe = (value: unknown) =>
            typeof value === "string" && /^[A-Z0-9_]{1,48}$/.test(value)
                ? value
                : "UNKNOWN";
        startup = `startup_failed code=${safe(code)} cause=${safe(cause)}`;
        proc.kill("SIGTERM");
    });
    const deadline = setTimeout(() => {
        deadlineReached = true;
        proc.kill("SIGKILL");
    }, 120_000);
    try {
        let port;
        for await (const line of createInterface({ input: proc.stdout })) {
            const event = JSON.parse(line);
            if (event.event === "listening") port = event.port;
            if (event.event !== "database_ready") continue;
            assert.ok(Number.isInteger(port) && port > 0);
            const origin = "http://127.0.0.1:" + port;
            assert.equal((await fetch(origin + "/api/ready")).status, 200);
            const value = await work(browserClient(origin));
            completed = true;
            return value;
        }
    } finally {
        clearTimeout(deadline);
        if (proc.exitCode === null && proc.signalCode === null)
            proc.kill(kill && completed ? "SIGKILL" : "SIGTERM");
        const [code, signal] = await exited;
        await stopped(root);
        if (completed) {
            assert.ok(!deadlineReached, "安装包运行超时");
            if (kill) assert.equal(signal, "SIGKILL");
            else assert.equal(code, 0);
        }
    }
    const [code, signal] = await exited;
    throw new Error(
        `安装包未就绪：${startup} deadline=${deadlineReached} exitCode=${code} signal=${signal}`,
    );
}

export async function update(root: string, pkg: string, fail: boolean) {
    const child = spawn(join(pkg, "update"), [], {
        env: { ...env, SIDDHI_DATA: root },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 180000,
    });
    const exited = once(child, "close");
    let result = "";
    await Promise.all(
        [child.stdout, child.stderr].map(async (stream) => {
            for await (const line of createInterface({ input: stream })) {
                if (line.startsWith('{"event":"update')) result = line;
            }
        }),
    );
    const [exit, signal] = await exited;
    assert.equal(signal, null);
    const receipt = JSON.parse(result);
    assert.equal(
        receipt.event,
        fail ? "update_failed" : "updated",
        receipt.code + "/" + receipt.cause,
    );
    assert.equal(exit === 0, !fail);
    if (fail) assert.equal(receipt.cause, "EACCES");
    else assert.equal(receipt.installed.major, 19);
    return { launcher: "package", exit, receipt };
}

// A killed app closes IPC, not necessarily the PG processes immediately. Wait
// for both live and staged postmasters without signalling any pidfile PID.
async function stopped(root: string) {
    const dirs = [root];
    for (const parent of [root, join(root, "backups")]) {
        if (!(await stat(parent, { throwIfNoEntry: false }))) continue;
        for (const entry of await readdir(parent))
            if (entry.startsWith(".restore-")) dirs.push(join(parent, entry));
    }
    const until = performance.now() + 25000;
    for (const dir of dirs) {
        const pid = join(dir, "pgdata", "postmaster.pid");
        while (await stat(pid, { throwIfNoEntry: false })) {
            assert.ok(performance.now() < until, "中断后自管实例未停止");
            await delay(40);
        }
    }
}

export async function injectUpdateFault(
    root: string,
    phase: "import" | "verify" | "mismatch",
) {
    const dir = process.env.SIDDHI_LAB_PACKAGE!;
    assert.ok(dir && isAbsolute(dir));
    const pkg = await realpath(dir);
    // ./update explicitly unsets NODE_OPTIONS. Use the same integrity check
    // and packaged entry, adding a preload only to this Node invocation.
    await promisify(execFile)(join(pkg, "verify"), [], {
        cwd: pkg,
        env,
        timeout: 120000,
    });
    const build = hash("sha256", await readFile(join(pkg, "SHA256SUMS")));
    const child = spawn(
        join(pkg, "bin/node"),
        [
            "--no-addons",
            "--import",
            "./scripts/offline.ts",
            "--import",
            "reylo/register",
            "--import",
            new URL("./upgrade-driver.ts", import.meta.url).href,
            "scripts/update.ts",
        ],
        {
            cwd: pkg,
            env: { ...env, SIDDHI_DATA: root, SIDDHI_LAB_PHASE: phase },
            stdio: ["ignore", "ignore", "pipe", "ipc"],
            timeout: 200000,
        },
    );
    const exited = once(child, "close");
    let failed = "";
    createInterface({ input: child.stderr! }).on("line", (line) => {
        if (line.startsWith('{"event":"update_failed"')) failed = line;
    });
    try {
        const event = await Promise.race([
            once(child, "message", {
                signal: AbortSignal.timeout(180000),
            }).then(([event]) => event),
            exited.then(([code, signal]) => {
                assert.fail(
                    `${phase} 注入点未到达：${code ?? signal} ${failed}`,
                );
            }),
        ]);
        assert.equal(
            event.phase,
            phase,
            `${phase}：${event.failure} ${event.code ?? ""}`,
        );
        assert.equal(event.build, build);
        assert.equal(event.restore, 2);
        const launcher = "./verify + bin/node --import (lab)";
        if (phase === "mismatch") {
            assert.equal(event.importExit, 0);
            assert.ok(event.changedSignature);
            const [exit, signal] = await exited;
            assert.equal(exit, 1);
            assert.equal(signal, null);
            const receipt = JSON.parse(failed);
            assert.equal(receipt.event, "update_failed");
            assert.equal(receipt.code, "MIGRATION_FAILED");
            assert.equal(receipt.cause, "UPDATE_VERIFY_FAILED");
            return { ...event, launcher, exit, signal, receipt };
        }
        if (phase === "import") {
            assert.equal(event.transactionActive, true);
            assert.equal(event.restoreSignal, "SIGKILL");
        } else {
            assert.equal(event.importExit, 0);
            assert.equal(event.beforeReceipt, true);
        }
        assert.ok(child.kill("SIGKILL"));
        const [code, signal] = await exited;
        assert.equal(code, null);
        assert.equal(signal, "SIGKILL", `${phase} 未被实际强制中断`);
        return {
            ...event,
            launcher,
            signal,
        };
    } finally {
        if (child.exitCode === null && child.signalCode === null)
            child.kill("SIGKILL");
        await exited;
        await stopped(root);
    }
}

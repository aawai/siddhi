import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir, statfs } from "node:fs/promises";
import { arch, cpus, release, totalmem, type } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { address, isolated, sameGroup } from "./isolation.ts";
const affinity = process.env.S19_SERVER_CPUS;
export async function environment(root: string) {
    const files = ["package.json", "pnpm-lock.yaml", "scripts/offline.ts"];
    for (const path of ["src", "shared", "scripts/scale", "reylo"]) {
        const entries = await readdir(path, {
            recursive: true,
            withFileTypes: true,
        });
        for (const entry of entries) {
            if (
                entry.isFile() &&
                /\.(ts|sql|lock)$/.test(entry.name) &&
                !entry.parentPath.includes(".cache")
            )
                files.push(join(entry.parentPath, entry.name));
        }
    }
    const hash = createHash("sha256");
    for (const file of files.sort())
        hash.update(file + "\0").update(await readFile(file));
    const fs = await statfs(root);
    const cgroup = (await readFile("/proc/self/cgroup", "utf8")).trim();
    const controller = join(
        "/sys/fs/cgroup",
        cgroup.startsWith("0::") ? cgroup.slice(3) : "",
    );
    return {
        os: type(),
        kernel: release(),
        arch: arch(),
        node: process.version,
        icu: process.versions.icu,
        cpu: cpus()[0].model,
        logicalCpus: cpus().length,
        memoryBytes: totalmem(),
        filesystemType: fs.type,
        freeBytes: fs.bavail * fs.bsize,
        cpuMax: await readFile(join(controller, "cpu.max"), "utf8").then(
            (x) => x.trim(),
            () => null,
        ),
        memoryMax: await readFile(join(controller, "memory.max"), "utf8").then(
            (x) => x.trim(),
            () => null,
        ),
        clientCPUs: isolated ? "see reference.json" : await cpuset(process.pid),
        serverCPUs: affinity ?? "inherit",
        transport: isolated
            ? "HTTP over isolated veth; independent client service; local bundled PostgreSQL"
            : "HTTP 127.0.0.1; client and server processes on same host, bundled local PostgreSQL; not a frozen M4 reference environment",
        sourceSha256: hash.digest("hex"),
        entry: "src/main.ts --api-only",
    };
}
async function cpuset(pid: number) {
    return (await readFile(`/proc/${pid}/status`, "utf8")).match(
        /^Cpus_allowed_list:\s*(.*)$/m,
    )?.[1];
}

export async function serve<T>(
    directory: string,
    signal: AbortSignal,
    run: (origin: string, cpus: string | undefined) => Promise<T>,
) {
    signal.throwIfAborted();
    const args = [
        process.execPath,
        "--import",
        "./scripts/offline.ts",
        "--import",
        "reylo/register",
        "src/main.ts",
        "--api-only",
    ];
    if (affinity) args.unshift("/usr/bin/taskset", "-c", affinity);
    const host = isolated ? address : "127.0.0.1";
    const child = spawn(args[0], args.slice(1), {
        detached: true,
        stdio: ["ignore", "pipe", "inherit"],
        env: {
            PATH: process.env.PATH,
            TMPDIR: process.env.TMPDIR,
            HOST: host,
            PORT: isolated ? "3080" : "0",
            ...(isolated
                ? {
                      SIDDHI_ORIGIN: `http://${host}:3080`,
                      SIDDHI_ALLOW_HTTP: "1",
                  }
                : {}),
            SIDDHI_DATA: directory,
            NODE_ENV: "production",
        },
    });
    const closed = new Promise<number | null>((resolve) =>
        child.once("close", resolve),
    );
    const lines = createInterface({ input: child.stdout });
    try {
        const origin = await new Promise<string>((resolve, reject) => {
            let port: number;
            const startup = AbortSignal.any([
                signal,
                AbortSignal.timeout(120000),
            ]);
            const abort = () => reject(startup.reason);
            startup.addEventListener("abort", abort, { once: true });
            child.on("error", reject);
            lines.once("close", () => {
                startup.removeEventListener("abort", abort);
                reject(new Error("server closed before ready"));
            });
            lines.on("line", (line) => {
                if (!line.startsWith("{")) return;
                try {
                    const status = JSON.parse(line);
                    if (status.event === "listening") port = status.port;
                    if (status.event === "database_ready") {
                        assert(port > 0);
                        resolve(`http://${host}:${port}`);
                        lines.close();
                        child.stdout.resume();
                    }
                    if (status.event === "recovery_required")
                        reject(new Error("unexpected recovery mode"));
                } catch (error) {
                    reject(error);
                }
            });
        });
        if (isolated) {
            await sameGroup(child.pid!);
            // The setup connection is already stopped. Check the newly booted
            // postmaster inside the actual measured service on every restart.
            const group = (await readFile("/proc/self/cgroup", "utf8")).trim();
            const pids = (
                await readFile(
                    join("/sys/fs/cgroup", group.slice(3), "cgroup.procs"),
                    "utf8",
                )
            )
                .trim()
                .split("\n");
            const names = await Promise.all(
                pids.map((pid) =>
                    readFile(`/proc/${pid}/comm`, "utf8").catch(() => ""),
                ),
            );
            assert(
                names.some((name) => name.trim() === "postgres"),
                "PostgreSQL missing from server cgroup",
            );
        }
        return await run(origin, await cpuset(child.pid!));
    } finally {
        lines.close();
        child.stdout.resume();
        child.kill("SIGTERM");
        const timer = setTimeout(() => child.kill("SIGKILL"), 30000);
        try {
            assert.equal(await closed, 0, "unclean server shutdown");
        } finally {
            clearTimeout(timer);
        }
    }
}

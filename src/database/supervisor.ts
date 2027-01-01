import { execFile, fork, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { Client } from "pg";
import type { ClusterOptions, Endpoint } from "./cluster.ts";
import { pgBinary } from "./runtime.ts";
import { systemIdentifier } from "./system-id.ts";
import { errorCode, failure as databaseFailure } from "./storage.ts";
import type { PgMajor } from "./distributions.ts";
import { monitorDiskSpace } from "./diagnostics.ts";

type Launch = ClusterOptions & { port: number; pgMajor: PgMajor };

const shutdown = new AbortController();
const { signal } = shutdown;
for (const event of ["disconnect", "SIGINT", "SIGTERM"] as const) {
    process.once(event, () => shutdown.abort());
}

async function initialize({ pgdata, password, pgMajor }: Launch, host: string) {
    const initdb = pgBinary("initdb", pgMajor);
    // Reserve the directory exclusively, even if initdb would accept an
    // existing empty directory. Never recursively remove an installation.
    await mkdir(pgdata, { mode: 0o700 });
    const file = join(host, "password");
    await writeFile(file, password + "\n", { flag: "wx", mode: 0o600 });
    await promisify(execFile)(
        initdb,
        [
            "-D",
            pgdata,
            "--username=siddhi_admin",
            "--encoding=UTF8",
            "--locale=C",
            "--auth=scram-sha-256",
            `--pwfile=${file}`,
        ],
        { timeout: 30000, signal },
    );
    await rm(file);
}

async function ready(endpoint: Endpoint, pgdata: string, password: string) {
    const { host, port, pid } = endpoint;
    const deadline = performance.now() + 30000;
    while (performance.now() < deadline) {
        await delay(40, undefined, { signal });
        const status = await readFile(
            join(pgdata, "postmaster.pid"),
            "utf8",
        ).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return "";
        });
        const lines = status.split("\n");
        if (Number(lines[0]) !== pid || lines[7]?.trim() !== "ready") continue;
        const lock = await readFile(
            join(host, `.s.PGSQL.${port}.lock`),
            "utf8",
        );
        if (Number(lock.split("\n", 1)[0]) !== pid) break;

        const client = new Client({
            host,
            port,
            user: "siddhi_admin",
            database: "postgres",
            password,
            connectionTimeoutMillis: 2000,
            query_timeout: 2000,
        });
        try {
            await client.connect();
            await client.query("SELECT 1");
            return;
        } finally {
            await client.end();
        }
    }
    throw new Error("PG_NOT_READY");
}

async function serve(options: Launch, host: string, systemId: string) {
    const { pgdata, port, password, pgMajor } = options;
    const postgres = pgBinary("postgres", pgMajor);
    const linux = process.platform === "linux";
    const server = spawn(
        linux ? "/usr/bin/setpriv" : postgres,
        [
            ...(linux ? ["--pdeathsig", "SIGINT", postgres] : []),
            "-D",
            pgdata,
            "-c",
            `data_directory=${pgdata}`,
            "-c",
            "listen_addresses=",
            "-k",
            host,
            "-p",
            String(port),
        ],
        { stdio: ["ignore", "ignore", "pipe"] },
    );
    const diskFull = monitorDiskSpace(server.stderr);
    const exited = once(server, "close").finally(() => shutdown.abort());
    if (server.pid === undefined) {
        await exited;
        throw new Error("PG_SPAWN_FAILED");
    }
    const endpoint = {
        host,
        port,
        pid: server.pid,
        supervisorPid: process.pid,
        systemId,
    };
    try {
        await ready(endpoint, pgdata, password);
        signal.throwIfAborted();
        process.send?.(endpoint, (error: Error | null) => {
            if (error) shutdown.abort();
        });
        await once(signal, "abort");
    } catch (error) {
        if (diskFull()) throw databaseFailure("ENOSPC");
        throw error;
    } finally {
        await stop(server, exited);
    }
}

async function stop(server: ChildProcess, exited: Promise<unknown>) {
    // Signal only our unreaped child, never a PID read from the filesystem.
    if (server.exitCode !== null || server.signalCode !== null) {
        await exited;
        process.exitCode = 1;
        return;
    }
    server.kill("SIGINT");
    const force = setTimeout(() => server.kill("SIGQUIT"), 10000);
    const kill = setTimeout(() => server.kill("SIGKILL"), 15000);
    try {
        await exited;
        if (server.exitCode !== 0) process.exitCode = 1;
    } finally {
        clearTimeout(force);
        clearTimeout(kill);
    }
}

// Darwin has no PR_SET_PDEATHSIG. Put ownership of postgres in a separate
// child: loss of either the service or its supervisor closes the owner's IPC.
// The owner signals only its own ChildProcess, then reaps it before exiting.
function superviseDarwin(options: Launch) {
    const owner = fork(import.meta.filename, ["--owner"], {
        execArgv: [],
        stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    signal.addEventListener(
        "abort",
        () => {
            if (owner.connected) owner.disconnect();
        },
        { once: true },
    );
    owner.once(
        "message",
        (message: Endpoint | { error: string; cause?: string }) => {
            if (!process.connected) return;
            process.send?.(
                "error" in message
                    ? message
                    : { ...message, supervisorPid: process.pid },
                (error: Error | null) => {
                    if (error) shutdown.abort();
                },
            );
        },
    );
    owner.once("exit", (code) => {
        process.exitCode = code ?? 1;
        if (process.connected) process.disconnect?.();
    });
    owner.on("error", () => {
        shutdown.abort();
        if (!owner.pid) {
            process.exitCode = 1;
            if (process.connected) process.disconnect?.();
        }
    });
    owner.send(options);
}

process.once("message", async (options: Launch) => {
    if (signal.aborted || !process.connected) return;
    if (process.platform === "darwin" && process.argv[2] !== "--owner") {
        superviseDarwin(options);
        return;
    }
    let failure = options.initialize ? "PG_INIT_FAILED" : "PG_INVALID_DATA";
    let host: string | undefined;
    try {
        host = await mkdtemp("/tmp/siddhi-pg-");
        if (options.initialize) {
            await initialize(options, host);
        }
        const systemId = await systemIdentifier(
            options.pgdata,
            signal,
            options.pgMajor,
        );
        if (options.systemId && systemId !== options.systemId) {
            failure = "CLUSTER_MISMATCH";
            throw new Error(failure);
        }
        signal.throwIfAborted();
        failure = "PG_START_FAILED";
        await serve(options, host, systemId);
    } catch (error) {
        const cause =
            error instanceof Error &&
            "stderr" in error &&
            typeof error.stderr === "string" &&
            error.stderr.includes("No space left on device")
                ? "ENOSPC"
                : errorCode(error);
        if (process.connected) process.send?.({ error: failure, cause });
    } finally {
        if (host) await rm(host, { recursive: true, force: true });
        if (process.connected) process.disconnect?.();
    }
});

import { spawn } from "node:child_process";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { sandboxFilter } from "./filter.ts";
import { linuxArguments } from "./linux.ts";

export const sandboxOrigin = "http://127.0.0.1:32189";

/** Internal only. The authenticated parent selects the binary, fixed flags and
 * tools, supplies an exclusive 0700 quota-backed export and private per-run
 * gateway socket, and keeps them stable until stopped. Send material via send,
 * not args. homeFiles contains only synthetic HOME-relative configuration.
 * virtualKey is the expiring gateway grant, never a provider credential. */
export type SandboxOptions = {
    executable: string;
    args: readonly string[];
    tools?: Readonly<Record<string, string>>;
    workspace: string;
    gatewaySocket: string;
    homeFiles?: Readonly<Record<string, string>>;
    virtualKey?: string;
    deadline: Date;
    signal: AbortSignal;
    // The caller can revalidate authority after all asynchronous setup.
    beforeStart?: () => Promise<void>;
    onLine: (line: string) => void;
};

export type SandboxExit = {
    reason: "exit" | "stop" | "deadline" | "limit" | "failure";
    code: number | null;
};

export type SandboxSession = {
    send(line: string): Promise<void>;
    stop(): Promise<SandboxExit>;
    stopped: Promise<SandboxExit>;
};

const maxLine = 4 * 1024 * 1024;
const active = new Set<string>();

async function openFilter() {
    const dir = await mkdtemp("/tmp/siddhi-filter-");
    const path = dir + "/filter";
    try {
        await writeFile(path, sandboxFilter(), { mode: 0o600 });
        return await open(path);
    } finally {
        await rm(dir, { recursive: true });
    }
}

async function launch(options: SandboxOptions, probe: boolean) {
    const { workspace, signal, deadline, args, homeFiles, virtualKey } =
        options;
    const { gatewaySocket } = options;
    const remaining = deadline.getTime() - Date.now();
    if (!(remaining > 0 && remaining <= 86_400_000) || signal.aborted) {
        throw new Error("SANDBOX_INACTIVE");
    }
    if (active.has(workspace) || active.has(gatewaySocket)) {
        throw new Error("SANDBOX_BUSY");
    }
    active.add(workspace);
    active.add(gatewaySocket);
    try {
        const setup = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
        for (const name of Object.keys(homeFiles ?? {})) {
            if (
                name.split("/").some((part) => ["", ".", ".."].includes(part))
            ) {
                throw new Error("SANDBOX_CONFIG");
            }
        }
        const config = JSON.stringify({
            origin: sandboxOrigin,
            args,
            homeFiles,
            virtualKey,
            probe,
        });
        if (Buffer.byteLength(config) > maxLine) {
            throw new Error("SANDBOX_CONFIG");
        }
        const argv = await linuxArguments({ ...options, signal: setup });
        const filter = await openFilter();
        try {
            setup.throwIfAborted();
            return await supervise(argv, filter.fd, config, options, probe);
        } finally {
            await filter.close();
        }
    } catch (error) {
        active.delete(workspace);
        active.delete(gatewaySocket);
        if (error instanceof Error && /^SANDBOX_[A-Z]+$/.test(error.message)) {
            throw error;
        }
        throw new Error("SANDBOX_UNAVAILABLE");
    }
}

async function supervise(
    argv: string[],
    fd: number,
    config: string,
    options: SandboxOptions,
    probe: boolean,
): Promise<SandboxSession> {
    const { deadline, signal, workspace, gatewaySocket, onLine } = options;
    const child = spawn("/usr/bin/prlimit", argv, {
        env: {},
        cwd: "/",
        // Keep an extra pipe in the namespace reaper (--sync-fd), so close
        // waits for it too when the outer supervisor needs a forced stop.
        stdio: ["pipe", "pipe", "pipe", fd, "pipe"],
    });
    const stdin = child.stdin!;
    const stdout = child.stdout!;
    const stderrStream = child.stderr!;
    let markReady!: (ok: boolean) => void;
    let finish!: (exit: SandboxExit) => void;
    const ready = new Promise<boolean>((resolve) => {
        markReady = resolve;
    });
    const done = new Promise<SandboxExit>((resolve) => {
        finish = resolve;
    });
    let prepared = false;
    let authorized = false;
    let started = false;
    let reason: SandboxExit["reason"] | undefined;
    let fallback: NodeJS.Timeout | undefined;
    function stop(why: SandboxExit["reason"]) {
        if (!reason) {
            reason = why;
            // Let bwrap reap the PID namespace on supervisor EOF. If stdin is
            // blocked, --die-with-parent also covers detached descendants.
            if (!started) child.kill("SIGKILL");
            else {
                stdin.end();
                fallback = setTimeout(() => child.kill("SIGKILL"), 250);
            }
        }
        return done;
    }
    const cancel = () => void stop("stop");
    signal.addEventListener("abort", cancel, { once: true });
    const startup = setTimeout(() => stop("failure"), 10_000);
    const timer = setTimeout(
        () => stop("deadline"),
        deadline.getTime() - Date.now(),
    );
    child.on("error", () => stop("failure"));
    stdin.on("error", () => stop("failure"));
    stderrStream.on("error", () => stop("failure"));
    stdout.on("error", () => stop("failure"));
    child.once("close", (code) => {
        clearTimeout(startup);
        clearTimeout(timer);
        clearTimeout(fallback);
        signal.removeEventListener("abort", cancel);
        if (started || (probe && !reason && code === 0)) {
            active.delete(workspace);
            active.delete(gatewaySocket);
        }
        if (!started) markReady(probe && reason === undefined && code === 0);
        reason ??= code === null || pending ? "failure" : "exit";
        finish({ reason, code });
    });
    let stderr = 0;
    stderrStream.on("data", (chunk: Buffer) => {
        stderr += chunk.length;
        if (stderr > 1024 * 1024) void stop("limit");
    });
    async function dispatch() {
        await options.beforeStart?.();
        if (reason || signal.aborted || deadline.getTime() <= Date.now()) {
            void stop(signal.aborted ? "stop" : "deadline");
            return;
        }
        authorized = true;
        stdin.write("start\n");
    }
    let output = 0;
    let pending = "";
    stdout.setEncoding("utf8").on("data", (chunk: string) => {
        output += Buffer.byteLength(chunk);
        if (output > 64 * 1024 * 1024) return void stop("limit");
        const lines = (pending + chunk).split("\n");
        pending = lines.pop()!;
        for (const line of lines) {
            if (reason) return;
            if (Buffer.byteLength(line) > maxLine) return void stop("limit");
            if (!started) {
                if (!prepared && !probe && line === "prepared") {
                    prepared = true;
                    void dispatch().catch(() => stop("failure"));
                    continue;
                }
                if (line !== "ready" || !authorized)
                    return void stop("failure");
                clearTimeout(startup);
                started = true;
                markReady(true);
            } else {
                try {
                    onLine(line);
                } catch {
                    return void stop("failure");
                }
            }
        }
        if (pending.length > maxLine) void stop("limit");
    });
    stdin.write(config + "\n");
    if (!(await ready)) throw new Error("SANDBOX_UNAVAILABLE");
    return {
        stopped: done,
        stop: () => stop("stop"),
        async send(line) {
            if (
                reason ||
                /[\r\n]/.test(line) ||
                Buffer.byteLength(line) > maxLine ||
                stdin.writableLength > maxLine
            ) {
                throw new Error("SANDBOX_INPUT");
            }
            await new Promise<void>((resolve, reject) => {
                stdin.write(line + "\n", (error) => {
                    if (error) reject(new Error("SANDBOX_INPUT"));
                    else resolve();
                });
            });
        },
    };
}

/** Exercise the namespace, mounts and gateway connection without dispatch. */
export async function preflightSandbox(options: SandboxOptions): Promise<void> {
    await launch(options, true);
}

export function startSandbox(options: SandboxOptions): Promise<SandboxSession> {
    return launch(options, false);
}

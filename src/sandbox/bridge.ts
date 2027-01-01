// Runs inside the namespace. Only Node builtins are available here.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants, mkdirSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { dirname, join } from "node:path";
import type { SandboxOptions } from "./runtime.ts";

type Launch = Pick<SandboxOptions, "args" | "homeFiles" | "virtualKey"> & {
    origin: string;
    probe: boolean;
};

async function run(launch: Launch) {
    const { origin, args, virtualKey, homeFiles, probe } = launch;
    const home = "/home/agent";
    mkdirSync(home + "/.codex", { recursive: true });
    for (const [name, data] of Object.entries(homeFiles ?? {})) {
        const path = join(home, name);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, data, { flag: "wx", mode: 0o600 });
    }
    accessSync("/agent", constants.X_OK);
    accessSync("/work", constants.W_OK);
    const gateway = "/run/gateway.sock";
    const bridge = createServer((local) => {
        const remote = createConnection(gateway);
        const close = () => {
            remote.destroy();
            local.destroy();
        };
        for (const socket of [local, remote]) {
            socket.once("error", close);
            socket.once("close", close);
            socket.setTimeout(120_000, close);
        }
        local.pipe(remote).pipe(local);
    });
    bridge.maxConnections = 32;
    bridge.listen(Number(new URL(origin).port), "127.0.0.1");
    await once(bridge, "listening");
    const check = createConnection(gateway);
    await once(check, "connect");
    check.destroy();
    if (probe) process.exit(0);
    // Do not dispatch on configuration alone. The supervisor may stop us
    // while the mount or the gateway connection is still being checked.
    process.stdout.write("prepared\n");
    process.stdin.resume();
    let permission = "";
    while (!permission.endsWith("\n")) {
        const [part] = await once(process.stdin, "data");
        permission += part;
    }
    process.stdin.pause();
    if (permission !== "start\n") process.exit(1);

    const child = spawn("/agent", args, {
        env: {
            HOME: home,
            CODEX_HOME: home + "/.codex",
            PATH: "/bin",
            TMPDIR: "/tmp",
            LANG: "C.UTF-8",
            OPENAI_BASE_URL: origin + "/v1",
            ANTHROPIC_BASE_URL: origin,
            OPENAI_API_KEY: virtualKey,
            ANTHROPIC_API_KEY: virtualKey,
        },
        stdio: ["pipe", "pipe", "inherit"],
    });
    const exit = once(child, "exit");
    const ended = once(child.stdout, "end");
    child.stdin.on("error", () => process.exit(1));
    await once(child, "spawn");
    process.stdout.write("ready\n");
    child.stdout.pipe(process.stdout, { end: false });
    process.stdin.pipe(child.stdin);
    const [code] = await exit;
    // A detached helper can keep its parent's output descriptor open. Allow
    // a bounded drain, then close that pipe and reap the entire PID namespace.
    // Backpressure is not an orphaned writer. Suspend the drain timeout
    // while the parent cannot accept further output; its deadline still applies.
    let timer: NodeJS.Timeout | undefined;
    function draining() {
        clearTimeout(timer);
        if (!child.stdout.isPaused())
            timer = setTimeout(() => child.stdout.destroy(), 500);
    }
    if (!child.stdout.readableEnded && !child.stdout.closed) {
        child.stdout.on("pause", draining).on("resume", draining);
        draining();
        await Promise.race([ended, once(child.stdout, "close")]);
        child.stdout.off("pause", draining).off("resume", draining);
        clearTimeout(timer);
    }
    child.stdout.unpipe(process.stdout);
    // An empty write is a fence for all bytes queued by pipe().
    process.stdout.write("", (error) =>
        process.exit(error || !child.stdout.readableEnded ? 1 : (code ?? 1)),
    );
}

// EOF is a supervisor command, not the agent's cooperation with cancellation.
process.stdin.on("end", () => process.exit(0));
let input = "";
function configure(chunk: string) {
    input += chunk;
    if (!input.endsWith("\n")) return;
    process.stdin.off("data", configure);
    process.stdin.pause();
    void run(JSON.parse(input)).catch(() => process.exit(1));
    input = "";
}
process.stdin.setEncoding("utf8").on("data", configure);

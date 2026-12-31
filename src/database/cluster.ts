import { fork } from "node:child_process";
import { isAbsolute } from "node:path";
import { failure } from "./storage.ts";

export interface ClusterOptions {
    pgdata: string;
    password: string;
    initialize: boolean;
    port?: number;
}

export interface Endpoint {
    host: string;
    port: number;
    pid: number;
}

export async function launchCluster(options: ClusterOptions) {
    const { pgdata, password, port = 5432 } = options;
    if (
        process.getuid?.() === 0 ||
        !isAbsolute(pgdata) ||
        !password ||
        /[\r\n\0]/.test(password) ||
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65535
    ) {
        throw failure("PG_INVALID_OPTIONS");
    }

    // A separate session survives signals to the host's process group. Even
    // SIGKILL of the host closes IPC, triggering the same shutdown as stop().
    const supervisor = fork(new URL("./supervisor.ts", import.meta.url), {
        detached: true,
        execArgv: [],
        env: { LC_ALL: "C", PATH: "/usr/bin:/bin" },
        stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const closed = new Promise<number | null>((resolve) => {
        // There are no stdio streams to drain. Node may omit close after
        // the parent disconnects IPC; exit confirms the supervisor was reaped.
        supervisor.once("exit", resolve);
        supervisor.on("error", () => {
            if (!supervisor.pid) resolve(null);
            else if (supervisor.connected) supervisor.disconnect();
        });
    });
    async function stop() {
        if (supervisor.connected) supervisor.disconnect();
        if ((await closed) !== 0) throw failure("PG_STOP_FAILED");
    }

    return new Promise<Endpoint & { stop: typeof stop }>((resolve, reject) => {
        let reason = "PG_START_FAILED";
        supervisor.once("message", (message: Endpoint | string) => {
            if (typeof message === "string") reason = message;
            else resolve({ ...message, stop });
        });
        void closed.then(() => reject(failure(reason)));
        supervisor.send({ ...options, port });
    });
}

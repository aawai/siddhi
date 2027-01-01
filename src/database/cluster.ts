import { fork } from "node:child_process";
import { isAbsolute } from "node:path";
import { failure } from "./storage.ts";
import type { PgMajor } from "./distributions.ts";

export interface ClusterOptions {
    pgdata: string;
    password: string;
    initialize: boolean;
    pgMajor?: PgMajor;
    port?: number;
    systemId?: string;
}

export interface Endpoint {
    host: string;
    port: number;
    pid: number;
    supervisorPid: number;
    systemId: string;
}

export async function launchCluster(options: ClusterOptions) {
    const { pgdata, password, port = 5432, pgMajor = 19 } = options;
    if (
        !process.getuid?.() ||
        (pgMajor !== 19 && pgMajor !== 18) ||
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
    let active = true;
    const closed = new Promise<number | null>((resolve) => {
        // There are no stdio streams to drain. Node may omit close after
        // the parent disconnects IPC; exit confirms the supervisor was reaped.
        supervisor.once("exit", (code) => {
            active = false;
            resolve(code);
        });
        supervisor.on("error", () => {
            if (!supervisor.pid) resolve(null);
            else if (supervisor.connected) supervisor.disconnect();
        });
    });
    async function stop() {
        if (supervisor.connected) supervisor.disconnect();
        if ((await closed) !== 0) throw failure("PG_STOP_FAILED");
    }

    return new Promise<Endpoint & { stop: typeof stop; running(): boolean }>(
        (resolve, reject) => {
            let reason = failure("PG_START_FAILED");
            supervisor.once(
                "message",
                (message: Endpoint | { error: string; cause?: string }) => {
                    if ("error" in message)
                        reason = failure(
                            message.error,
                            message.cause ? failure(message.cause) : undefined,
                        );
                    else resolve({ ...message, stop, running: () => active });
                },
            );
            void closed.then(() => reject(reason));
            supervisor.send({ ...options, port, pgMajor });
        },
    );
}

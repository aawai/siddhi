import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { expect } from "@playwright/test";

const loader = [
    "--import",
    "./tests/support/loopback.ts",
    "--import",
    "./scripts/offline.ts",
    "--import",
    "reylo/register",
];

export function installation(
    directory: string,
    model?: { port: number; containsKey: (line: string) => boolean },
    networkRoot = process.env.SIDDHI_E2E_ROOT,
    release?: string,
) {
    const env = {
        ...process.env,
        SIDDHI_DATA: directory,
        SIDDHI_E2E_ROOT: networkRoot,
        HOST: "127.0.0.1",
        SIDDHI_ORIGIN: "",
    };
    let port = 0;
    const events: string[] = [];
    async function admin(...args: string[]) {
        const { stdout } = await promisify(execFile)(
            release ? "./admin" : process.execPath,
            release ? args : [...loader, "scripts/admin.ts", ...args],
            { cwd: release, env, timeout: 30000 },
        );
        events.push(args[0]);
        return JSON.parse(stdout);
    }
    async function serve<T>(
        expected: "database_ready" | "recovery_required",
        use: (origin: string) => Promise<T>,
        monitorRelease = false,
    ) {
        const startup = model
            ? loader.map((path) =>
                  path === "./tests/support/loopback.ts"
                      ? path + "?modelPort=" + model.port
                      : path,
              )
            : loader;
        // Release launchers unset NODE_OPTIONS. Only the separate monitored
        // replay starts the verified package runtime with a test preload.
        const command = !release
            ? [process.execPath, ...startup, "src/main.ts"]
            : monitorRelease
              ? [
                    "./bin/node",
                    "--no-addons",
                    "--import",
                    import.meta.resolve("../support/loopback.ts"),
                    "--import",
                    "./scripts/offline.ts",
                    "--import",
                    "reylo/register",
                    "src/main.ts",
                ]
              : ["./start"];
        const child = spawn(command[0], command.slice(1), {
            cwd: release,
            env: { ...env, PORT: String(port) },
            stdio: ["ignore", "pipe", model ? "pipe" : "inherit"],
        });
        const stopped = once(child, "close");
        const lines = createInterface({ input: child.stdout! });
        let leaked = false;
        if (model) {
            const inspect = (line: string) => {
                leaked ||= model.containsKey(line);
            };
            lines.on("line", inspect);
            createInterface({ input: child.stderr! }).on("line", inspect);
        }
        const timeout = setTimeout(() => child.kill("SIGTERM"), 30000);
        try {
            // Keep draining stdout while the browser runs, but only retain lifecycle events.
            const started = await new Promise<string>((resolve, reject) => {
                lines.on("line", (line) => {
                    if (!line.startsWith("{")) return;
                    const { event, port: bound } = JSON.parse(line);
                    if (event === "listening") port = bound;
                    if (
                        event === "database_ready" ||
                        event === "recovery_required"
                    )
                        resolve(event);
                });
                lines.once("close", () =>
                    reject(new Error("Service exited before readiness")),
                );
            });
            clearTimeout(timeout);
            expect(started).toBe(expected);
            events.push(started);
            const origin = "http://127.0.0.1:" + port;
            expect((await fetch(origin + "/api/ready")).status).toBe(
                expected === "database_ready" ? 200 : 503,
            );
            return await use(origin);
        } finally {
            clearTimeout(timeout);
            child.kill("SIGTERM");
            const [code, signal] = await stopped;
            expect({ code, signal, leaked }).toEqual({
                code: 0,
                signal: null,
                leaked: false,
            });
            events.push("stopped");
        }
    }
    return { admin, serve, events };
}

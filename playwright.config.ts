import { defineConfig } from "@playwright/test";

import { join } from "node:path";

const root = process.env.SIDDHI_E2E_ROOT;
if (!root)
    throw new Error("Use pnpm test:e2e for isolated disposable databases");
const server =
    "node --import ./tests/support/loopback.ts --import ./scripts/offline.ts --import reylo/register src/main.ts";
const gracefulShutdown = { signal: "SIGTERM" as const, timeout: 10000 };
const host = "http://127.0.0.1:";
const built = host + "33180";
const dev = host + "33174";
export default defineConfig({
    testDir: "tests/e2e",
    // Each project shares one real installation and a single bootstrap owner.
    workers: 2,
    forbidOnly: true,
    reporter: [["list"], ["./tests/e2e/required.ts"]],
    webServer: [
        {
            command: server,
            gracefulShutdown,
            env: {
                SIDDHI_DATA: join(root, "production"),
                PORT: "33180",
                HOST: "127.0.0.1",
            },
            url: built + "/api/ready",
        },
        {
            command: server + " --api-only",
            gracefulShutdown,
            env: {
                SIDDHI_DATA: join(root, "development"),
                PORT: "33181",
                SIDDHI_ORIGIN: dev,
                HOST: "127.0.0.1",
            },
            url: host + "33181/api/ready",
        },
        {
            command: "pnpm run dev:web --port 33174",
            env: { PORT: "33181" },
            url: dev + "/",
        },
    ],
    projects: [
        { name: "production", workers: 1, use: { baseURL: built } },
        { name: "development", workers: 1, use: { baseURL: dev } },
        { name: "restart", testDir: "tests/recovery", workers: 1 },
    ],
});

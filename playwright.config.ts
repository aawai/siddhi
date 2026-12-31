import { defineConfig } from "@playwright/test";

const host = "http://127.0.0.1:";
const built = host + "33180";
const dev = host + "33174";
export default defineConfig({
    testDir: "tests/e2e",
    forbidOnly: true,
    reporter: [["list"], ["./tests/e2e/required.ts"]],
    webServer: [
        {
            command: "node src/main.ts",
            env: { PORT: "33180", HOST: "127.0.0.1" },
            url: built + "/api/ready",
        },
        {
            command: "node src/main.ts --api-only",
            env: { PORT: "33181", HOST: "127.0.0.1" },
            url: host + "33181/api/ready",
        },
        {
            command: "pnpm run dev:web --port 33174",
            env: { PORT: "33181" },
            url: dev + "/",
        },
    ],
    projects: [
        { name: "production", use: { baseURL: built } },
        { name: "development", use: { baseURL: dev } },
    ],
});

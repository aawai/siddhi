import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";

const app = new Hono();
app.get("/api/health", (c) => c.json({ status: "ok" }));

if (!process.argv.includes("--api-only")) {
    app.use("*", serveStatic({ root: "./web/dist" }));
}

serve(
    {
        fetch: app.fetch,
        hostname: process.env.HOST ?? "127.0.0.1",
        port: Number(process.env.PORT ?? 3080),
    },
    ({ address, port }) => console.log(`Siddhi: http://${address}:${port}`),
);

import { listen } from "./server.ts";

const hostname = process.env.HOST ?? "127.0.0.1";
const server = await listen({
    hostname,
    port: Number(process.env.PORT ?? 3080),
    apiOnly: process.argv.includes("--api-only"),
});
console.info(
    JSON.stringify({ event: "listening", hostname, port: server.port }),
);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, async () => {
        await server.stop();
    });
}

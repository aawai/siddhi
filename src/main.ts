import { listen } from "./server.ts";
import { openDatabase, type Database } from "./database/instance.ts";
import { errorCode } from "./database/storage.ts";

const hostname = process.env.HOST ?? "127.0.0.1";
let database: Database | undefined;
const server = await listen({
    hostname,
    port: Number(process.env.PORT ?? 3080),
    apiOnly: process.argv.includes("--api-only"),
    database: () => database,
    origin: process.env.SIDDHI_ORIGIN,
    allowHttp: process.env.SIDDHI_ALLOW_HTTP === "1",
    ready: () => database?.ready() ?? false,
});
console.info(
    JSON.stringify({ event: "listening", hostname, port: server.port }),
);
const starting = openDatabase().then(
    (instance) => {
        database = instance;
        console.info(
            JSON.stringify({
                event: instance.safeMode
                    ? "recovery_required"
                    : "database_ready",
            }),
        );
    },
    (error: unknown) => {
        process.exitCode = 1;
        console.error(
            JSON.stringify({
                event: "startup_failed",
                code: errorCode(error),
                cause: errorCode((error as Error).cause),
            }),
        );
    },
);
async function stop() {
    await server.stop();
    await starting;
    await database?.stop();
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, stop);

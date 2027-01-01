import { startLeaseClock } from "./execution-clock.ts";
import { startInbox } from "./inbox/dispatch.ts";
import { abandonHosted } from "./models/control.ts";
import { reconcileInterrupted } from "./metering/recovery.ts";
import { rebuildMissing } from "./search/index.ts";
import { startBackups } from "./backups/schedule.ts";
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
const drains: Array<() => Promise<void>> = [];
const starting = openDatabase()
    .then(async (instance) => {
        if (!instance.safeMode) {
            try {
                await reconcileInterrupted(instance);
                await abandonHosted(instance);
                await rebuildMissing(instance.pool);
            } catch (e) {
                await instance.stop();
                throw e;
            }
            drains.push(
                startInbox(instance.pool),
                startBackups(instance),
                startLeaseClock(instance.pool),
            );
        }
        database = instance;
        console.info(
            JSON.stringify({
                event: instance.safeMode
                    ? "recovery_required"
                    : "database_ready",
            }),
        );
    })
    .catch((error: unknown) => {
        process.exitCode = 1;
        console.error(
            JSON.stringify({
                event: "startup_failed",
                code: errorCode(error),
                cause: errorCode((error as Error).cause),
            }),
        );
    });
async function stop() {
    await server.stop();
    await starting;
    try {
        await Promise.all(drains.map((stop) => stop()));
    } finally {
        await database?.stop();
    }
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, stop);

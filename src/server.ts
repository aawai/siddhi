import { serve } from "@hono/node-server";
import { once } from "node:events";
import { createApp, type AppOptions } from "./app.ts";
import { drainHosted } from "./hosted/run.ts";

export async function listen(options: AppOptions & { port: number }) {
    const shutdown = new AbortController();
    let draining = false;
    const shuttingDown = options.shuttingDown
        ? AbortSignal.any([shutdown.signal, options.shuttingDown])
        : shutdown.signal;
    const app = createApp({
        ...options,
        shuttingDown,
        ready: () => !draining && (options.ready?.() ?? true),
    });
    const server = serve({
        fetch: app.fetch,
        hostname: options.hostname ?? "127.0.0.1",
        port: options.port,
    });
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
        throw new Error("Expected TCP listener");
    let pending: Promise<void> | undefined;
    return {
        port: address.port,
        stop() {
            draining = true;
            shutdown.abort();
            return (pending ??= new Promise<void>((resolve, reject) =>
                server.close((error) => (error ? reject(error) : resolve())),
            ).finally(() => drainHosted(shuttingDown)));
        },
    };
}

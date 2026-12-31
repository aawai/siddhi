import { expect, type Page, type TestInfo } from "@playwright/test";

// Each actor has a separate context. Include new tabs, and refuse non-app
// destinations before connecting. Keep counts only, never private URLs.
export async function localTraffic(origin: string, ...actors: Page[]) {
    const counts = { requests: 0, sockets: 0, external: 0 };
    for (const actor of actors) {
        const context = actor.context();
        await context.route("**/*", (route) => {
            counts.requests++;
            if (new URL(route.request().url()).origin === origin)
                return route.continue();
            counts.external++;
            return route.abort();
        });
        await context.routeWebSocket(/.*/, async (socket) => {
            counts.sockets++;
            const url = new URL(socket.url());
            url.protocol = url.protocol === "wss:" ? "https:" : "http:";
            if (url.origin === origin) socket.connectToServer();
            else {
                counts.external++;
                await socket.close();
            }
        });
    }
    return async (info: TestInfo) => {
        console.info(info.title.split(":")[0], "browser requests", counts);
        await info.attach("browser-network-counts", {
            body: JSON.stringify(counts),
            contentType: "application/json",
        });
        expect(counts.requests).toBeGreaterThan(0);
        expect(counts.external).toBe(0);
    };
}

// Preloaded only in the real E2E application servers. This installation uses
// a private Unix socket for PG. Deny all TCP before resolution except the
// recovery harness’s explicit disposable model listener. Never log targets.
import { Socket } from "node:net";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const report = join(
    process.env.SIDDHI_E2E_ROOT!,
    "server-network-" + process.pid + ".json",
);
const modelPort = new URL(import.meta.url).searchParams.get("modelPort");
const counts = { tcpAttempts: 0, unixSockets: 0, modelConnections: 0 };
function record() {
    writeFileSync(report, JSON.stringify(counts));
}
record();
Socket.prototype.connect = new Proxy(Socket.prototype.connect, {
    apply(connect, socket, args) {
        const first = Array.isArray(args[0]) ? args[0][0] : args[0];
        const path = typeof first === "string" ? first : first?.path;
        if (typeof path === "string" && path.startsWith("/")) {
            counts.unixSockets++;
            return Reflect.apply(connect, socket, args);
        }
        if (
            modelPort &&
            first?.host === "127.0.0.1" &&
            String(first.port) === modelPort
        ) {
            counts.modelConnections++;
            return Reflect.apply(connect, socket, args);
        }
        counts.tcpAttempts++;
        record();
        throw new Error("NETWORK_DISABLED_DURING_MANUAL_ACCEPTANCE");
    },
});
process.once("exit", record);

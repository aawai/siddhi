import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";

export const isolated =
    process.env.S19_MODE === "formal" || process.env.S19_MODE === "smoke";
export const formal = process.env.S19_MODE === "formal";
export const address = "10.19.0.1";
export const endpoint = join(process.env.TMPDIR ?? "/tmp", "client.sock");
export type Job =
    | { kind: "metric"; input: object }
    | { kind: "transfer"; args: string[] };

// Control traffic only. The mode-0700 scratch directory is shared by the two
// services. Session headers never pass through argv, logs or the output tree.
export async function dispatch(job: Job) {
    const socket = connect(endpoint);
    socket.end(JSON.stringify(job));
    let reply = "";
    for await (const chunk of socket) reply += chunk;
    assert(reply === "pass" || reply === "fail", "client disconnected");
    return reply === "pass";
}

// The private-node protocol only allows cleartext on loopback. Preserve both
// original HTTP endpoints and Host checks, tunnelling bytes over the isolated
// veth. No change to product trust rules, no routing outside the namespace.
export async function bridge(port: number, client: boolean) {
    const loopback = "127.0.0.1";
    const sockets = new Set<Socket>();
    const listener = createServer((incoming) => {
        const outgoing = connect(port, client ? address : loopback);
        for (const socket of [incoming, outgoing]) {
            sockets.add(socket);
            socket.on("error", () => socket.destroy());
            socket.on("close", () => {
                sockets.delete(socket);
                (socket === incoming ? outgoing : incoming).destroy();
            });
        }
        incoming.pipe(outgoing).pipe(incoming);
    });
    listener.listen(port, client ? loopback : address);
    await once(listener, "listening");
    return () => {
        listener.close();
        for (const socket of sockets) socket.destroy();
    };
}

export async function sameGroup(pid: number) {
    const group = (id: number) => readFile(`/proc/${id}/cgroup`, "utf8");
    assert.equal(
        await group(pid),
        await group(process.pid),
        "process outside server cgroup",
    );
}

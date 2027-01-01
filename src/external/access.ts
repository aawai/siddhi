import { isIPv6 } from "node:net";
import type { PoolClient } from "pg";
import type { RequestContext } from "../api.ts";
import {
    authenticateExecutor,
    executionTransaction,
    type ExecutionPrincipal,
} from "../execution/service.ts";
import type { Policy } from "../identity/network.ts";
import { notFound, Rejection } from "../write.ts";

const loopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"];

function denied(): never {
    throw new Rejection(401, "EXECUTOR_REQUIRED", "执行凭据无效或已过期");
}

function bearer(c: RequestContext) {
    const token = /^Bearer +([A-Za-z0-9_-]{43})$/i.exec(
        c.req.header("Authorization") ?? "",
    );
    if (!token) denied();
    return token[1];
}

export function checkTransport(c: RequestContext, policy: Policy) {
    const { socket, rawHeaders } = c.env.incoming;
    const local =
        loopback.includes(socket.remoteAddress ?? "") &&
        loopback.includes(socket.localAddress ?? "");
    const hostname = isIPv6(policy.hostname)
        ? `[${policy.hostname}]`
        : policy.hostname;
    const host = new URL(
        policy.origin ?? `http://${hostname}:${socket.localPort}`,
    ).host;
    // A plaintext upstream is trusted only behind a loopback-bound HTTPS
    // terminator. A forwarded header never upgrades a public HTTP listener.
    const proxy =
        policy.secure &&
        local &&
        (loopback.includes(policy.hostname) ||
            policy.hostname === "localhost") &&
        c.req.header("X-Forwarded-Proto") === "https";
    if (
        c.req.header("Host")?.toLowerCase() !== host ||
        (policy.secure
            ? !("encrypted" in socket && socket.encrypted) && !proxy
            : !(policy.local && local))
    )
        denied();
    // Node may discard duplicate singleton headers when constructing Headers.
    let auth = 0,
        hosts = 0,
        proto = 0;
    for (let i = 0; i < rawHeaders.length; i += 2) {
        const name = rawHeaders[i].toLowerCase();
        if (name === "authorization") auth++;
        if (name === "host" || name === ":authority") hosts++;
        if (name === "x-forwarded-proto" && proxy) {
            proto++;
            continue;
        }
        if (
            name === "cookie" ||
            name === "origin" ||
            name === "referer" ||
            name === "sec-fetch-site" ||
            name === "forwarded" ||
            name === "x-real-ip" ||
            name.startsWith("x-forwarded-") ||
            name.startsWith("x-expected-")
        )
            denied();
    }
    if (auth !== 1 || hosts !== 1 || proto > 1) denied();
    bearer(c);
}

// Read bounded bodies off-connection, but only return validation errors to
// authenticated callers. Successful requests authenticate in their transaction.
export async function validated<T>(c: RequestContext, read: () => Promise<T>) {
    try {
        return await read();
    } catch (error) {
        if (!(error instanceof Rejection)) throw error;
        return withExecutor(c, async () => {
            throw error;
        });
    }
}

export async function withExecutor<T>(
    c: RequestContext,
    work: (client: PoolClient, principal: ExecutionPrincipal) => Promise<T>,
): Promise<T> {
    const token = bearer(c);
    try {
        return await executionTransaction(c.get("db").pool, async (client) =>
            work(client, await authenticateExecutor(client, token)),
        );
    } catch (error) {
        if (
            error instanceof Rejection &&
            (error.status === 403 || error.status === 404)
        )
            notFound();
        throw error;
    }
}

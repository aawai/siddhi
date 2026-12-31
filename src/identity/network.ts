import { isIPv6 } from "node:net";
import type { Context } from "hono";
import type { Environment } from "../app.ts";
import { Rejection } from "../write.ts";

const localAddresses = new Set([
    "127.0.0.1",
    "::1",
    "[::1]",
    "localhost",
    "::ffff:127.0.0.1",
]);
export function listenerPolicy(
    hostname: string,
    origin?: string,
    allowHttp = false,
) {
    const local = localAddresses.has(hostname);
    if (!origin) {
        if (!local) throw new Error("SIDDHI_ORIGIN_REQUIRED");
        return {
            origin: undefined,
            hostname,
            secure: false,
            insecure: false,
            local: true,
        };
    }
    const url = URL.parse(origin);
    if (
        !url ||
        !["https:", "http:"].includes(url.protocol) ||
        url.origin !== origin
    )
        throw new Error("INVALID_SIDDHI_ORIGIN");
    const secure = url.protocol === "https:";
    const loopback = local && localAddresses.has(url.hostname);
    if (!secure && !loopback && !allowHttp)
        throw new Error("SIDDHI_ALLOW_HTTP_REQUIRED");
    return {
        origin: url.origin,
        hostname,
        secure,
        insecure: !secure && !loopback,
        local: loopback,
    };
}
export type Policy = ReturnType<typeof listenerPolicy>;
export type RequestPolicy = Pick<Policy, "secure" | "insecure"> & {
    localSetup: boolean;
};
function denied(): never {
    throw new Rejection(
        403,
        "ORIGIN_DENIED",
        "请求来源不匹配，请从配置的服务地址打开悉地",
    );
}
export function checkRequest(
    c: Context<Environment>,
    policy: Policy,
): RequestPolicy {
    const { secure, insecure } = policy;
    const socket = c.env.incoming.socket;
    const hostname = isIPv6(policy.hostname)
        ? "[" + policy.hostname + "]"
        : policy.hostname;
    const base = new URL(
        policy.origin ?? "http://" + hostname + ":" + socket.localPort,
    );
    if (c.req.header("Host")?.toLowerCase() !== base.host) denied();
    if (!["GET", "HEAD"].includes(c.req.method)) {
        const origin = c.req.header("Origin");
        const source =
            origin ?? URL.parse(c.req.header("Referer") ?? "")?.origin;
        if (source !== base.origin) denied();
    }
    const localSetup =
        policy.local &&
        localAddresses.has(socket.remoteAddress ?? "") &&
        !["Forwarded", "X-Forwarded-For", "X-Real-IP"].some(
            (name) => c.req.header(name) !== undefined,
        );
    return { secure, insecure, localSetup };
}

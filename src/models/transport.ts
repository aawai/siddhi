import dns from "node:dns/promises";
import { addAbortListener } from "node:events";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import type {
    ModelPurpose,
    OriginPermission,
    SourceKind,
} from "../../shared/providers.ts";
import { endpointUrl } from "../../shared/providers.ts";
import { Rejection } from "../write.ts";

export type Destination = Readonly<{
    baseUrl: string;
    origin: string;
    kind: SourceKind;
}>;
declare const authorized: unique symbol;
export type AuthorizedDestination = Destination & {
    readonly [authorized]: true;
};
type Pin = { url: URL; address: string };
// Only objects issued here carry a pin. Neither serialization nor copying an
// approved destination can transfer it to another request.
const resolved = new WeakMap<Destination, Pin>();
const approved = new WeakMap<
    AuthorizedDestination,
    Pin & { purpose: ModelPurpose }
>();

function denied(): never {
    throw new Rejection(403, "MODEL_TARGET", "模型目标或用途未获准。");
}
const failed = () => new Rejection(503, "MODEL_FAILED", "模型上游请求失败。");
const timeout = () =>
    new Rejection(503, "MODEL_TIMEOUT", "模型上游请求超时或已中断。");
const limit = () => new Rejection(413, "MODEL_LIMIT", "模型上游响应超限。");

// RFC 1918 and IPv6 unique local are the only private exceptions. Link-local,
// shared, transition, documentation, benchmark and platform routes stay closed.
const special = new BlockList();
for (const range of [
    "0.0.0.0/8",
    "100.64.0.0/10",
    "169.254.0.0/16",
    "192.0.0.0/24",
    "192.0.2.0/24",
    "192.31.196.0/24",
    "192.52.193.0/24",
    "192.88.99.0/24",
    "192.175.48.0/24",
    "198.18.0.0/15",
    "198.51.100.0/24",
    "203.0.113.0/24",
    "224.0.0.0/3",
    "2001::/23",
    "2001:db8::/32",
    "2002::/16",
    "2620:4f:8000::/48",
    "3fff::/20",
]) {
    const [ip, bits] = range.split("/");
    special.addSubnet(ip, Number(bits), isIP(ip) === 6 ? "ipv6" : "ipv4");
}
special.addAddress("168.63.129.16");
special.addAddress("fd00:ec2::254", "ipv6");
special.addAddress("fd20:ce::254", "ipv6");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const privateV6 = new BlockList();
privateV6.addSubnet("fc00::", 7, "ipv6");

function classify(ip: string): SourceKind {
    const family = isIP(ip);
    if (
        !family ||
        ip.includes("%") ||
        special.check(ip, family === 6 ? "ipv6" : "ipv4")
    )
        denied();
    if (family === 6) {
        if (ip === "::1") return "loopback";
        if (privateV6.check(ip, "ipv6")) return "private";
        if (!globalV6.check(ip, "ipv6")) denied();
        return "public";
    }
    const [a, b] = ip.split(".").map(Number);
    if (a === 127) return "loopback";
    if (
        a === 10 ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168)
    )
        return "private";
    return "public";
}

async function lookup(host: string, signal: AbortSignal) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    return new Promise<string[]>((resolve, reject) => {
        const stop = addAbortListener(deadline, () => reject(timeout()));
        dns.lookup(host, { all: true, order: "verbatim" })
            .then(
                (entries) => resolve(entries.map((entry) => entry.address)),
                () => reject(failed()),
            )
            .finally(() => stop[Symbol.dispose]());
    });
}

export async function resolveEndpoint(
    baseUrl: string,
    signal: AbortSignal,
): Promise<Destination> {
    if (signal.aborted) throw timeout();
    const url = endpointUrl(baseUrl) ?? denied();
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = isIP(host) ? [host] : await lookup(host, signal);
    if (signal.aborted) throw timeout();
    if (!addresses.length) denied();
    const kind = classify(addresses[0]);
    for (let i = 1; i < addresses.length; i++)
        if (classify(addresses[i]) !== kind) denied();
    const target = Object.freeze({ baseUrl, origin: url.origin, kind });
    resolved.set(target, { url, address: addresses[0] });
    return target;
}

export function authorizeOrigin(
    target: Destination,
    purpose: ModelPurpose,
    grants: readonly OriginPermission[],
): AuthorizedDestination {
    const pin = resolved.get(target);
    if (!pin) denied();
    const plaintext = pin.url.protocol === "http:";
    let allowed = target.kind === "public" && !plaintext;
    for (const rule of grants) {
        if (
            rule.origin !== target.origin ||
            rule.kind !== target.kind ||
            rule.purpose !== purpose
        )
            continue;
        if (!rule.allow || plaintext !== rule.plaintext) denied();
        allowed = true;
    }
    if (!allowed) denied();
    resolved.delete(target);
    const result = Object.freeze({ ...target }) as AuthorizedDestination;
    approved.set(result, { ...pin, purpose });
    return result;
}

type ModelRequest = {
    protocol: "openai" | "anthropic";
    apiKey: string | null;
    path: "models" | "chat/completions" | "responses" | "messages";
    body?: string;
    signal: AbortSignal;
    operationId: string;
};

function requestHeaders(
    { protocol, apiKey, path, operationId, body }: ModelRequest,
    generation: boolean,
) {
    if (protocol !== "openai" && protocol !== "anthropic") denied();
    if (generation) {
        if (
            typeof body !== "string" ||
            !(protocol === "anthropic"
                ? path === "messages"
                : path === "chat/completions" || path === "responses")
        )
            denied();
    } else if (path !== "models" || body !== undefined) denied();
    if (
        typeof operationId !== "string" ||
        !/^[\x21-\x7e]{1,128}$/.test(operationId)
    )
        denied();
    const headers: Record<string, string> = {
        accept: generation
            ? "application/json, text/event-stream"
            : "application/json",
        "idempotency-key": operationId,
    };
    if (generation) headers["content-type"] = "application/json";
    if (protocol === "anthropic") headers["anthropic-version"] = "2023-06-01";
    if (apiKey !== null) {
        if (typeof apiKey !== "string" || !/^[\x21-\x7e]{1,8192}$/.test(apiKey))
            denied();
        if (protocol === "anthropic") headers["x-api-key"] = apiKey;
        else headers.authorization = "Bearer " + apiKey;
    }
    return headers;
}

function statusError(status: number) {
    if (status >= 300 && status < 400)
        return new Rejection(503, "MODEL_REDIRECT", "模型上游重定向已拒绝。");
    if (status === 401 || status === 403)
        return new Rejection(503, "MODEL_AUTH", "模型上游鉴权失败。");
    if (status === 404 || status === 405 || status === 501)
        return new Rejection(
            503,
            "MODEL_UNSUPPORTED",
            "模型上游不支持此接口。",
        );
    if (status === 408 || status === 504) return timeout();
    if (status === 413) return limit();
    return failed();
}

// Do not move dispatch behind an await: the caller holds the shutdown gate
// through request.end(), not through receipt of the response headers.
export function openModel(
    target: AuthorizedDestination,
    request: ModelRequest,
): Promise<Response> {
    // Initialization errors must escape synchronously. A returned promise means
    // request.end() accepted the request, even if the first read then fails.
    let resolve!: (value: Response) => void;
    let reject!: (reason: Rejection) => void;
    const pin = approved.get(target);
    if (!pin) denied();
    approved.delete(target);
    const { url, address, purpose } = pin;
    const generation = purpose === "generation";
    const maxBytes = (generation ? 32 : 2) * 1024 * 1024;
    const { signal, path, body } = request;
    const headers = requestHeaders(request, generation);
    if (signal.aborted) throw timeout();
    const response = new Promise<Response>((ok, fail) => {
        resolve = ok;
        reject = fail;
    });
    let outgoing: http.ClientRequest | undefined;
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let done = false;
    const timer = setTimeout(
        () => finish(timeout()),
        generation ? 480_000 : 10_000,
    );
    const abort = addAbortListener(signal, () => finish(timeout()));
    function finish(error?: Rejection) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        abort[Symbol.dispose]();
        outgoing?.destroy();
        if (error) {
            if (controller) controller.error(error);
            else reject(error);
        }
    }
    function receive(input: http.IncomingMessage) {
        input.on("error", () => finish(failed()));
        if (done) return input.destroy();
        const status = input.statusCode ?? 0;
        if (status < 200 || status >= 300) return finish(statusError(status));
        if (Number(input.headers["content-length"]) > maxBytes)
            return finish(limit());
        const type = input.headers["content-type"]
            ?.split(";", 1)[0]
            .trim()
            .toLowerCase();
        if (
            (type !== "application/json" &&
                !(generation && type === "text/event-stream")) ||
            input.headers["content-encoding"] ||
            status === 204 ||
            status === 205
        )
            return finish(failed());
        let bytes = 0;
        const stream = new ReadableStream<Uint8Array>({
            start(sink) {
                controller = sink;
                input.on("data", (chunk: Buffer) => {
                    if (done) return;
                    bytes += chunk.byteLength;
                    if (bytes > maxBytes) return finish(limit());
                    sink.enqueue(chunk);
                    if (sink.desiredSize === 0) input.pause();
                });
                input.once("end", () => {
                    if (done) return;
                    sink.close();
                    finish();
                });
            },
            pull() {
                input.resume();
            },
            cancel() {
                finish();
            },
        });
        resolve(
            new Response(stream, {
                status,
                headers: { "content-type": type },
            }),
        );
    }
    try {
        const secure = url.protocol === "https:";
        const client = secure ? https : http;
        // Dial only the literal pin. The original authority remains the
        // Host and TLS identity, with no SNI extension for literal IPs.
        outgoing = client.request(
            {
                hostname: address,
                port: url.port || (secure ? 443 : 80),
                servername:
                    isIP(url.hostname) || url.hostname.startsWith("[")
                        ? ""
                        : url.hostname,
                rejectUnauthorized: true,
                agent: false,
                method: generation ? "POST" : "GET",
                path: url.pathname.replace(/\/$/, "") + "/" + path,
                headers: { ...headers, host: url.host },
            },
            receive,
        );
        outgoing.on("error", () => finish(failed()));
        outgoing.once("upgrade", (_response, socket) => {
            socket.destroy();
            finish(failed());
        });
        outgoing.end(body);
    } catch {
        finish();
        throw failed();
    }
    return response;
}

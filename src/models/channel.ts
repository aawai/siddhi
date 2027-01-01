import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import {
    createServer,
    type IncomingMessage,
    type ServerResponse,
} from "node:http";
import type { Lease } from "../../shared/execution.ts";
import type { DatabaseTarget } from "../database/target.ts";
import { activeLease } from "../execution/live.ts";
import {
    forbidden,
    invalid,
    Rejection,
    sha256,
    transaction,
} from "../write.ts";
import { requireGeneration } from "./control.ts";
import { modelGate } from "./gate.ts";
import { generate } from "./gateway.ts";
import { authorizeGateway, type Permission } from "./host.ts";

const limit = 4 * 1024 * 1024;
const routes = new Set([
    "/v1/responses",
    "/v1/chat/completions",
    "/v1/messages",
]);

// Namespace SDK idempotency keys under this run. Never let client-provided
// header data choose another run's operation ID or reach the provider.
function operation(runId: string, key: string | undefined) {
    if (key === undefined) return randomUUID();
    if (!/^[\x21-\x7e]{1,128}$/.test(key)) invalid("无效的请求标识");
    const hash = sha256(runId + ":" + key);
    return [
        hash.slice(0, 8),
        hash.slice(8, 12),
        "8" + hash.slice(13, 16),
        "a" + hash.slice(17, 20),
        hash.slice(20, 32),
    ].join("-");
}
async function bodyOf(req: IncomingMessage, credential: string) {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let total = 0;
    let text = "";
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        total += chunk.length;
        if (total > limit)
            throw new Rejection(413, "MODEL_LIMIT", "请求超过限制");
        text += decoder.decode(chunk, { stream: true });
    }
    text += decoder.decode();
    let body: unknown;
    try {
        body = JSON.parse(text);
    } catch {
        invalid("无效的请求内容");
    }
    if (JSON.stringify(body).includes(credential)) forbidden();
    return body;
}

// No TCP listener or shared bearer directory. A sandbox can reach exactly one
// private socket, which is unarmed during preflight and never changes runs.
export async function openChannel(
    db: DatabaseTarget,
    workspaceId: string,
    parent: AbortSignal,
) {
    const dir = await mkdtemp("/tmp/siddhi-model-");
    const gatewaySocket = dir + "/gateway.sock";
    const gate = modelGate(db.pool, workspaceId);
    const stop = new AbortController();
    const signal = AbortSignal.any([parent, stop.signal]);
    const pending = new Set<Promise<void>>();
    let credential: Buffer | undefined;
    let permission: Permission | undefined;
    let expiry: NodeJS.Timeout | undefined;
    let unwatch: (() => void) | undefined;
    let closed: Promise<void> | undefined;
    const server = createServer(
        { maxHeaderSize: 16384, requestTimeout: 30000, headersTimeout: 10000 },
        (req, res) => {
            res.setHeader("connection", "close");
            const task = handle(req, res).catch((error: unknown) => {
                if (res.headersSent || res.destroyed) {
                    res.destroy();
                    return;
                }
                const status = error instanceof Rejection ? error.status : 503;
                const code =
                    error instanceof Rejection ? error.code : "MODEL_FAILED";
                res.writeHead(status, {
                    "content-type": "application/json",
                }).end(
                    JSON.stringify({
                        error: {
                            code,
                            message: "模型请求未完成，请核对授权与订单",
                        },
                    }),
                );
            });
            pending.add(task);
            void task.finally(() => pending.delete(task));
        },
    );
    server.maxConnections = 16;
    server.maxRequestsPerSocket = 1;
    server.setTimeout(120000, (socket) => socket.destroy());
    async function handle(req: IncomingMessage, res: ServerResponse) {
        const url = req.url;
        if (
            !permission ||
            !credential ||
            signal.aborted ||
            req.method !== "POST" ||
            !url ||
            !routes.has(url)
        )
            forbidden();
        const headers = req.headersDistinct;
        const anthropic = url === "/v1/messages";
        const selected = headers[anthropic ? "x-api-key" : "authorization"];
        if (
            selected?.length !== 1 ||
            headers[anthropic ? "authorization" : "x-api-key"] ||
            headers.cookie ||
            headers["proxy-authorization"] ||
            headers["content-encoding"] ||
            headers["content-type"]?.length !== 1 ||
            !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(
                headers["content-type"][0],
            ) ||
            (headers["idempotency-key"]?.length ?? 0) > 1
        )
            forbidden();
        const token = anthropic
            ? selected[0]
            : /^Bearer ([^ ]+)$/.exec(selected[0])?.[1];
        if (
            !token ||
            !timingSafeEqual(credential, Buffer.from(sha256(token), "hex"))
        )
            forbidden();
        const gone = new AbortController();
        res.once("close", () => gone.abort());
        const requestSignal = AbortSignal.any([signal, gone.signal]);
        const operationId = operation(
            permission.grant.runId,
            headers["idempotency-key"]?.[0],
        );
        const body = await bodyOf(req, token);
        // Background CLI probes (catalog, title or capability checks) are not
        // the delegated coding turn and must never consume its model grant.
        if (
            permission.toolRun &&
            (!body ||
                typeof body !== "object" ||
                !("tools" in body) ||
                !Array.isArray(body.tools) ||
                !body.tools.length)
        )
            forbidden();
        requestSignal.throwIfAborted();
        await generate(db, permission, {
            operationId,
            body,
            path: url.slice(4),
            signal: requestSignal,
            async write(chunk, stream) {
                if (!res.headersSent)
                    res.writeHead(200, {
                        "content-type": stream
                            ? "text/event-stream"
                            : "application/json",
                        "cache-control": "no-store",
                    });
                if (!res.write(chunk))
                    await once(res, "drain", { signal: requestSignal });
            },
        });
        res.end();
    }
    async function dispose() {
        stop.abort();
        clearTimeout(expiry);
        unwatch?.();
        credential = undefined;
        const ended = new Promise<void>((resolve) =>
            server.close(() => resolve()),
        );
        server.closeAllConnections();
        await ended;
        await Promise.all(pending);
        await rm(dir, { recursive: true, force: true });
    }
    function close() {
        return (closed ??= dispose());
    }
    try {
        signal.throwIfAborted();
        server.listen(gatewaySocket);
        await once(server, "listening");
        signal.throwIfAborted();
    } catch (error) {
        await close();
        throw error;
    }
    // Tear down idle/partially uploaded requests as well as active streams.
    signal.addEventListener("abort", () => server.closeAllConnections(), {
        once: true,
    });
    async function activate(
        lease: Lease,
        approvalId: string,
        maxOutputTokens: number,
    ) {
        return gate.decide(async () => {
            signal.throwIfAborted();
            if (permission) forbidden();
            const bound = await transaction(db.pool, async (c) => {
                const grant = await authorizeGateway(
                    c,
                    lease,
                    approvalId,
                    maxOutputTokens,
                );
                if (grant.workspaceId !== workspaceId) forbidden();
                signal.throwIfAborted();
                // Reserve the channel before COMMIT. A competing channel must
                // roll back its approval consumption, not lose the approval.
                unwatch = gate.watch(lease.runId, stop);
                return grant;
            }).catch((error) => {
                unwatch?.();
                unwatch = undefined;
                throw error;
            });
            signal.throwIfAborted();
            const virtualKey =
                "sk-siddhi-" + randomBytes(32).toString("base64url");
            permission = bound;
            credential = Buffer.from(sha256(virtualKey), "hex");
            expiry = setTimeout(
                () => stop.abort(),
                Math.max(0, Date.parse(bound.grant.expiresAt) - Date.now()),
            );
            async function beforeStart() {
                await gate.decide(() =>
                    transaction(db.pool, async (c) => {
                        signal.throwIfAborted();
                        await requireGeneration(
                            c,
                            workspaceId,
                            bound.generation,
                        );
                        const { run } = await activeLease(c, lease);
                        if (
                            run.state === "waiting" ||
                            Date.parse(bound.grant.expiresAt) <= Date.now()
                        )
                            forbidden();
                    }),
                );
            }
            return { virtualKey, beforeStart, signal, gatewaySocket };
        });
    }
    return { gatewaySocket, signal, activate, close };
}

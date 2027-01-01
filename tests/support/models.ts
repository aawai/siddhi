import assert from "node:assert/strict";
import { randomBytes, randomUUID as id } from "node:crypto";
import { once } from "node:events";
import { createServer, type RequestListener, request } from "node:http";
import type { TestContext } from "node:test";
import { accountView } from "../../shared/accounts.ts";
import type { ActionPlan, Capability } from "../../shared/execution.ts";
import {
    modelDirectory,
    exitHistory,
    type ModelChange,
} from "../../shared/providers.ts";
import { claimAction, listActions } from "../../src/execution/service.ts";
import { openChannel } from "../../src/models/channel.ts";
import { modelGate } from "../../src/models/gate.ts";
import { enqueueHosted } from "../../src/models/host.ts";
import { fingerprint, transaction } from "../../src/write.ts";
import { database } from "./database.ts";
import { selection } from "./delivery.ts";
import { threePeople } from "./identity.ts";

export const sampleBody = {
    model: "local-text",
    messages: [{ role: "user", content: "输出一个字" }],
};
export function callChannel(
    socketPath: string,
    token: string,
    options: {
        body?: unknown;
        path?: string;
        headers?: Record<string, string>;
    } = {},
) {
    return new Promise<{ status: number; text: string }>((resolve, reject) => {
        const outgoing = request(
            {
                socketPath,
                method: "POST",
                agent: false,
                path: options.path ?? "/v1/chat/completions",
                headers: {
                    "content-type": "application/json",
                    authorization: "Bearer " + token,
                    ...options.headers,
                },
            },
            (response) => {
                let text = "";
                response.setEncoding("utf8");
                response.on("data", (chunk) => {
                    text += chunk;
                });
                response.once("error", reject);
                response.once("end", () =>
                    resolve({ status: response.statusCode!, text }),
                );
            },
        );
        outgoing.once("error", reject);
        outgoing.end(JSON.stringify(options.body ?? sampleBody));
    });
}

export async function modelFixture(
    t: TestContext,
    options: {
        paid?: boolean;
        allow?: boolean;
        listen?: RequestListener;
        dns?: boolean;
        unknown?: boolean;
    } = {},
) {
    const db = await database(t);
    const people = await threePeople(t, db);
    const { a, workspaceId, projectId, actorId } = people;
    const flow = await selection(people, "受控运行：核对保存策略");
    const item = await flow.agree();
    const key = randomBytes(24).toString("hex");
    const received: {
        path?: string;
        authorized: boolean;
        id?: string;
        body: string;
    }[] = [];
    const server = createServer((req, res) => {
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (chunk) => {
            body += chunk;
        });
        req.on("end", () => {
            received.push({
                path: req.url,
                authorized:
                    req.headers.authorization === "Bearer " + key &&
                    !req.headers.cookie &&
                    !req.headers["x-origin"],
                id: req.headers["idempotency-key"]?.toString(),
                body,
            });
            if (options.listen) {
                options.listen(req, res);
                return;
            }
            res.writeHead(200, {
                "content-type": "application/json",
                "x-private-debug": key,
            });
            res.end(
                JSON.stringify({
                    choices: [
                        {
                            index: 0,
                            message: { role: "assistant", content: "好" },
                            finish_reason: "stop",
                        },
                    ],
                    usage: {
                        prompt_tokens: 11,
                        completion_tokens: 2,
                        total_tokens: 13,
                    },
                }),
            );
        });
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const origin =
        "http://" + (options.dns ? "localhost" : "127.0.0.1") + ":" + addr.port;
    const space = "/workspaces/" + workspaceId;
    const root = space + "/ai";
    const directory = async () => modelDirectory.parse(await a.read(root));
    const exits = async () => exitHistory.parse(await a.read(root + "/exits"));
    const account = async () =>
        accountView.parse(
            await a.read(space + "/metering?projectId=" + projectId),
        );
    const control = async (enabled: boolean) =>
        a.write(root + "/control", {
            operationId: id(),
            generation: (await directory()).generation,
            enabled,
        });
    const grant = (allow: boolean) =>
        a.write(root + "/origins", {
            operationId: id(),
            kind: "loopback",
            purpose: "generation",
            origin,
            plaintext: true,
            allow,
        });
    const provider = {
        providerId: null,
        revision: 0,
        operationId: id(),
        baseUrl: origin + "/v1",
        name: "临时回环",
        protocol: "openai",
        enabled: true,
        key,
    };
    const { id: providerId } = await a.write(root + "/providers", provider);
    const rate = options.unknown ? null : options.paid ? 1000000 : 0;
    const change: ModelChange = {
        providerId,
        providerRevision: 1,
        modelId: null,
        revision: 0,
        operationId: id(),
        name: sampleBody.model,
        displayName: "本机隔离样本",
        enabled: true,
        isDefault: true,
        inputMicrosPerMillion: rate,
        outputMicrosPerMillion: rate,
        info: {
            text: { supported: true, source: "manual" },
            tools: { supported: true, source: "manual" },
            vision: { supported: null, source: "unknown" },
            image: { supported: null, source: "unknown" },
            contextTokens: 8192,
            contextSource: "manual",
        },
    };
    const { id: modelId } = await a.write(root + "/models", change);
    if (options.allow !== false) await grant(true);
    await control(true);
    const model = {
        modelId,
        modelRevision: 1,
        providerId,
        providerRevision: 1,
    };
    const limits = {
        maxCalls: options.paid ? 1 : 4,
        maxParallel: 1,
        maxSeconds: 600,
        retries: 0,
        budgetMicros: options.paid ? 8300 : 0,
    };
    const ref = { key: "text.assist", version: 1 };
    const capability: Capability = {
        ...ref,
        name: "只读建议",
        inputs: ["document"],
        outputs: ["text"],
        permissions: ["read", "checkpoint", "submit", "model"],
        prerequisites: [],
        executors: ["omp", "codex"],
        estimateMicros: limits.budgetMicros,
        limits,
        interruptible: true,
        reversible: false,
        checkpoint: "snapshot",
        unit: "paragraph",
        dependencies: [],
        verification: "按原文逐项核对",
        preview: "text",
        metering: "gateway",
        lookup: "manual",
    };
    await a.write(space + "/execution/capabilities", {
        operationId: id(),
        capability,
    });
    if (options.paid)
        for (const scope of [null, projectId])
            await a.write(space + "/metering/budgets", {
                operationId: id(),
                projectId: scope,
                revision: 0,
                limitMicros: limits.budgetMicros,
            });
    const plan: ActionPlan = {
        operationId: id(),
        revision: item.revision,
        agreementId: item.agreementId!,
        capability: ref,
        title: "核对",
        task: "给出建议",
        stop: "信息不足停问",
        executor: "omp",
        mode: 1,
        control: "strict",
        shadow: false,
        limits,
        model,
        nodeId: null,
        materials: [],
        paths: { allow: [], deny: [] },
        dependsOn: [],
    };
    const gate = modelGate(db.pool, workspaceId);
    const enqueue = (value = plan) =>
        gate.decide(() =>
            transaction(db.pool, (c) =>
                enqueueHosted(c, actorId, item.id, value),
            ),
        );
    async function claim() {
        const { principal } = await enqueue();
        const { lease } = await transaction(db.pool, async (c) => {
            const [{ actionId, runId, generation, authGeneration }] =
                await listActions(c, principal);
            return claimAction(c, principal, {
                operationId: id(),
                actionId,
                runId,
                generation,
                authGeneration,
            });
        });
        const bounds = {
            ...lease,
            action: "model",
            target: providerId,
            version: fingerprint(model),
            params: fingerprint({ model, limits }),
            maxMicros: limits.budgetMicros,
            expiresAt: new Date(Date.now() + 180000).toISOString(),
        };
        const path = flow.path + "/approvals";
        const { id: approvalId } = await a.write(path, {
            operationId: id(),
            bounds,
            parameters: { action: "model" },
        });
        await a.write(path + "/decisions", {
            operationId: id(),
            approvalId,
            bounds,
            allow: true,
            reason: "仅允许本次受控调用",
        });
        return { lease, principal, approvalId };
    }
    async function channel() {
        const pipe = await openChannel(
            db,
            workspaceId,
            new AbortController().signal,
        );
        t.after(pipe.close);
        const bound = await claim();
        const config = await pipe.activate(bound.lease, bound.approvalId, 64);
        const call = (options?: Parameters<typeof callChannel>[2]) =>
            callChannel(pipe.gatewaySocket, config.virtualKey, options);
        return { ...bound, pipe, config, call };
    }
    return {
        ...people,
        db,
        flow,
        plan,
        change,
        provider,
        model,
        root,
        space,
        received,
        directory,
        account,
        exits,
        control,
        grant,
        enqueue,
        claim,
        channel,
    };
}

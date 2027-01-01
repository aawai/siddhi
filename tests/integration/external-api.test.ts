import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    nodeRegistration,
    type AvailableAction,
    type ClaimReceipt,
    type EventReceipt,
    type RunHistory,
} from "../../shared/execution.ts";
import { gitOverview } from "../../shared/git.ts";
import { maxRequestBytes } from "../../shared/http.ts";
import { selection, secondDraft } from "../support/delivery.ts";
import { executionFixture } from "../support/execution.ts";
import { softwareFixture } from "../support/git.ts";
import { database } from "../support/database.ts";
import { rejected, threePeople } from "../support/identity.ts";
import {
    executor,
    prefix,
    protocolVersion,
} from "../support/external-client.ts";

const id = () => crypto.randomUUID();

test("S09 外部凭据与浏览器、转发请求隔离；错误请求不能探测端点", async (t) => {
    const { api, a, node, root } = await executionFixture(t);
    const client = executor(api.origin, node.token!);
    const bad = executor(api.origin, "x".repeat(43));
    for (const path of ["/schemas", "/actions", "/missing", "/runs/" + id()]) {
        await rejected(await bad.send(path), 401, "EXECUTOR_REQUIRED");
        await rejected(
            await fetch(api.origin + prefix + path),
            401,
            "EXECUTOR_REQUIRED",
        );
    }
    await rejected(await bad.send("/poll", {}), 401, "EXECUTOR_REQUIRED");
    await rejected(await client.send("/missing"), 404, "NOT_FOUND");
    const invalidHeaders: Record<string, string>[] = [
        { Cookie: "" },
        { Origin: api.origin },
        { Origin: "https://other.invalid" },
        { "Sec-Fetch-Site": "cross-site" },
        { Forwarded: "proto=https" },
        { "X-Forwarded-Proto": "https" },
        { "X-Forwarded-For": "127.0.0.1" },
        { Authorization: `Basic ${node.token}` },
    ];
    for (const headers of invalidHeaders) {
        await rejected(
            await client.send("/schemas", undefined, headers),
            401,
            "EXECUTOR_REQUIRED",
        );
    }
    const authorization = `Bearer ${node.token}`;
    for (const headers of [
        [
            "Host",
            new URL(api.origin).host,
            "Authorization",
            authorization,
            "Authorization",
            authorization,
        ],
        ["Host", "other.invalid", "Authorization", authorization],
    ]) {
        const status = await new Promise<number | undefined>(
            (resolve, reject) => {
                request(
                    api.origin + prefix + "/schemas",
                    { headers },
                    (res) => {
                        res.resume();
                        resolve(res.statusCode);
                    },
                )
                    .on("error", reject)
                    .end();
            },
        );
        assert.equal(status, 401);
    }
    await rejected(
        await a.send("/../execution/v1/actions", {
            headers: { authorization },
        }),
        401,
        "EXECUTOR_REQUIRED",
    );
    assert.notEqual(
        (
            await fetch(api.origin + "/api/v1" + root, {
                headers: { authorization },
            })
        ).status,
        200,
    );
    await rejected(
        await client.send("/events", { body: "a".repeat(maxRequestBytes) }),
        413,
        "TOO_LARGE",
    );
    await rejected(
        await bad.send("/mcp", { jsonrpc: "2.0", method: "tools/list", id: 0 }),
        401,
        "EXECUTOR_REQUIRED",
    );
});

test("S09 MCP 无会话协商、严格工具清单、错误与通知均不触发领取", async (t) => {
    const f = await executionFixture(t);
    const { rpc, json, send } = executor(f.api.origin, f.node.token!);
    const init = await rpc("initialize", {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: "integration", version: "1" },
    });
    assert.ok(
        init.result &&
            typeof init.result === "object" &&
            "protocolVersion" in init.result,
    );
    assert.equal(init.result.protocolVersion, protocolVersion);
    const notice = await send("/mcp", {
        jsonrpc: "2.0",
        method: "notifications/initialized",
    });
    assert.equal(notice.status, 202);
    assert.equal(await notice.text(), "");
    assert.deepEqual((await rpc("ping")).result, {});
    assert.equal((await send("/mcp")).status, 405);
    const schemas = await json<Record<string, unknown>>("/schemas");
    const { tools } = (await rpc("tools/list")).result as {
        tools: { name: string; inputSchema: { type: string } }[];
    };
    assert.deepEqual(tools.map((v) => v.name).sort(), [
        "cancel_run",
        "claim_action",
        "get_receipt",
        "get_run",
        "list_actions",
        "send_event",
    ]);
    for (const tool of tools) {
        assert.equal(tool.inputSchema.type, "object");
        assert.ok(schemas[tool.name]);
    }
    for (const name of [
        "sign",
        "runCommand",
        "constructor",
        "__proto__",
        "toString",
    ]) {
        assert.equal((await rpc("tools/call", { name })).error?.code, -32602);
    }
    assert.equal((await rpc("resources/list")).error?.code, -32601);
    assert.equal(
        (
            await rpc("tools/call", {
                name: "get_receipt",
                arguments: { operationId: id(), eventId: id() },
            })
        ).error?.code,
        -32602,
    );
    const command = await f.available();
    assert.equal(
        (
            await rpc("tools/call", {
                name: "claim_action",
                arguments: { ...command, control: "strict" },
            })
        ).error?.code,
        -32602,
    );
    const response = await send("/mcp", {
        jsonrpc: "2.0",
        method: "tools/call",
        params: { name: "claim_action", arguments: command },
    });
    assert.equal(response.status, 202);
    assert.equal((await f.available()).runId, command.runId);
    const invalid = await send("/mcp", [
        { jsonrpc: "2.0", method: "ping", id: 1 },
    ]);
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
    });
    const malformed = await fetch(f.api.origin + prefix + "/mcp", {
        method: "POST",
        headers: {
            Authorization: `Bearer ${f.node.token}`,
            "Content-Type": "application/json",
        },
        body: "{",
    });
    assert.equal(malformed.status, 400);
    assert.deepEqual(await malformed.json(), {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
    });
});

test("S09 MCP 领取、REST 追问答复和继续，跨协议重放并仅交待核对产物", async (t) => {
    const f = await executionFixture(t);
    const { call, json, send } = executor(f.api.origin, f.node.token!);
    const actions = await call<AvailableAction[]>("list_actions", {});
    assert.deepEqual(await json("/actions"), actions);
    const { actionId, runId, generation, authGeneration } = actions[0];
    const command = {
        actionId,
        runId,
        generation,
        authGeneration,
        operationId: id(),
    };
    const claimed = await call<ClaimReceipt>("claim_action", command);
    assert.deepEqual(await json("/claim", command), claimed);
    assert.deepEqual(
        await json("/receipts/operations/" + command.operationId),
        claimed,
    );
    const { lease } = claimed;
    const run = "/runs/" + runId;
    for (const query of [
        "?after=-1",
        "?after=1&after=2",
        "?after=1e2",
        "?after=9007199254740992",
        "?actor=other",
    ]) {
        await rejected(await send(run + query), 400, "INVALID_INPUT");
    }
    assert.deepEqual(
        (await json<RunHistory>(run + "?after=2147483648")).events,
        [],
    );
    const heartbeat = {
        ...lease,
        type: "heartbeat",
        eventId: id(),
        sequence: 1,
    };
    const renewed = await json("/events", heartbeat);
    const cursor = await json<RunHistory>(run + "/status");
    assert.equal(cursor.sequence, 1);
    assert.equal(cursor.id, lease.runId);
    assert.ok(
        !("materials" in cursor) &&
            !("events" in cursor) &&
            !("plan" in cursor),
    );
    assert.deepEqual(await call("send_event", heartbeat), renewed);
    assert.deepEqual(
        await call("get_receipt", { eventId: heartbeat.eventId }),
        renewed,
    );
    await rejected(
        await send("/receipts/operations/" + heartbeat.eventId),
        404,
        "NOT_FOUND",
    );
    await rejected(
        await send("/events", { ...heartbeat, sequence: 2 }),
        409,
        "IDEMPOTENCY_CONFLICT",
    );
    assert.equal(
        (
            await call<{ status: number }>(
                "send_event",
                { ...heartbeat, eventId: id(), sequence: 3 },
                true,
            )
        ).status,
        409,
    );
    const ask = await json<EventReceipt>("/events", {
        ...lease,
        type: "ask",
        eventId: id(),
        sequence: 2,
        body: "如何保留编辑？",
    });
    const resume = { ...lease, type: "continue", eventId: id(), sequence: 3 };
    await rejected(await send("/events", resume), 422, "INVALID_TRANSITION");
    const answer = {
        operationId: id(),
        type: "answer",
        revision: ask.revision,
        reason: "保留本地草稿",
    };
    await f.a.write(f.runPath(runId) + "/commands", answer);
    const status = await json<RunHistory>(run + "?after=" + ask.revision);
    assert.deepEqual(
        status.events.map((e) => e.payload),
        [answer],
    );
    assert.deepEqual(
        await call("get_run", { runId, after: ask.revision }),
        status,
    );
    assert.equal(
        (await call<EventReceipt>("send_event", resume)).state,
        "running",
    );
    const submit = {
        ...lease,
        ...f.flow.candidate(secondDraft),
        attachmentIds: [],
        sequence: 4,
        eventId: id(),
    };
    await rejected(
        await send("/events", { ...submit, signed: true }),
        400,
        "INVALID_INPUT",
    );
    const done = await call<EventReceipt>("send_event", submit);
    assert.equal(done.state, "submitted");
    assert.deepEqual(await json("/receipts/events/" + submit.eventId), done);
    assert.equal((await f.overview()).actions[0].candidateId, null);
    assert.equal((await f.flow.read()).revision, f.item.revision);
});

test("S10 轮询不泄露其他项目，取消只影响本租约，吊销后拒绝续租和重放", async (t) => {
    const f = await executionFixture(t);
    const client = executor(f.api.origin, f.node.token!);
    const { id: projectId } = await f.a.write(
        `/workspaces/${f.workspaceId}/projects`,
        { name: "其他项目", private: true },
    );
    const other = nodeRegistration.parse(
        await f.a.write(f.root + "/nodes", {
            ...f.grant,
            operationId: id(),
            projectId,
        }),
    );
    const foreign = executor(f.api.origin, other.token!);
    const poll = { capabilities: f.grant.capabilities, active: [] };
    assert.deepEqual(await foreign.json("/poll", poll), {
        actions: [],
        stop: [],
    });
    assert.deepEqual(await client.json("/poll", poll), {
        actions: await client.json("/actions"),
        stop: [],
    });
    const claim = await f.available();
    await rejected(await foreign.send("/claim", claim), 404, "NOT_FOUND");
    const { lease } = await client.json<ClaimReceipt>("/claim", claim);
    const cancel = { ...lease, operationId: id(), reason: "节点维护" };
    await rejected(await foreign.send("/cancel", cancel), 404, "NOT_FOUND");
    await rejected(
        await foreign.send("/receipts/operations/" + claim.operationId),
        404,
        "NOT_FOUND",
    );
    assert.equal(
        (
            await foreign.call<{ status: number }>(
                "get_run",
                { runId: lease.runId },
                true,
            )
        ).status,
        404,
    );
    const stop = await client.json("/cancel", cancel);
    assert.deepEqual(await client.call("cancel_run", cancel), stop);
    assert.deepEqual(await client.json("/poll", { ...poll, active: [lease] }), {
        actions: [],
        stop: [lease.runId],
    });
    await f.a.write(`${f.root}/nodes/${f.node.id}/disable`, {
        operationId: id(),
    });
    await rejected(
        await client.send("/events", {
            ...lease,
            eventId: id(),
            sequence: 1,
            type: "heartbeat",
        }),
        401,
        "EXECUTOR_REQUIRED",
    );
    await rejected(
        await client.send("/receipts/operations/" + cancel.operationId),
        401,
        "EXECUTOR_REQUIRED",
    );
});

test("S09 外部 Git 补丁绑定完整租约、调用身份、操作指纹；结果仍待核对", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "siddhi-external-"));
    const old = process.env.SIDDHI_GIT_REPOSITORIES;
    t.after(async () => {
        if (old === undefined) delete process.env.SIDDHI_GIT_REPOSITORIES;
        else process.env.SIDDHI_GIT_REPOSITORIES = old;
        await rm(root, { recursive: true, force: true });
    });
    const sample = await softwareFixture(root);
    process.env.SIDDHI_GIT_REPOSITORIES = JSON.stringify([sample.remote]);
    const people = await threePeople(t, await database(t));
    const { api, a, b, executorId, projectId, workspaceId } = people;
    const flow = await selection(people, "修复保存逻辑");
    await flow.send(b, {
        type: "answer",
        questionId: flow.questionId,
        body: "核对原操作",
    });
    await flow.send(a, flow.decision());
    const draft = await flow.send(a, {
        ...flow.proposal(),
        scope: "为 src/save.ts 标注冲突处理策略",
        exclusions: "不改测试",
    });
    const agreementId = draft.agreements.at(-1)!.id;
    await flow.send(a, { type: "requestConfirmation", agreementId });
    await flow.send(a, { type: "activate", agreementId });
    const item = await flow.send(a, { type: "assign", assigneeId: executorId });
    const git = flow.path + "/git";
    const paths = { allow: ["src/save.ts"], deny: ["test/"] };
    await a.write(git + "/checkouts", {
        operationId: id(),
        revision: item.revision,
        repository: sample.remote,
        ref: "main",
        paths,
    });
    const checkout = gitOverview.parse(await a.read(git)).checkouts[0];
    const ref = { key: "git.save", version: 1 };
    const limits = {
        budgetMicros: 0,
        maxCalls: 0,
        maxSeconds: 120,
        maxParallel: 1,
        retries: 0,
    };
    const directory = "/workspaces/" + workspaceId + "/execution";
    await a.write(directory + "/capabilities", {
        operationId: id(),
        capability: {
            ...ref,
            name: "外部补丁",
            inputs: ["git"],
            outputs: ["patch"],
            permissions: ["read", "git", "submit"],
            prerequisites: [],
            executors: ["external"],
            estimateMicros: 0,
            limits,
            interruptible: true,
            reversible: false,
            checkpoint: "none",
            unit: "file",
            dependencies: [],
            verification: "人工核对补丁",
            preview: "diff",
            metering: "free",
            lookup: "byOperation",
        },
    });
    const issue = async () =>
        nodeRegistration.parse(
            await a.write(directory + "/nodes", {
                operationId: id(),
                name: "外部修复",
                kind: "external",
                projectId,
                capabilities: [ref],
                expiresAt: new Date(Date.now() + 3600000).toISOString(),
            }),
        );
    const node = await issue();
    const client = executor(api.origin, node.token!);
    const other = executor(api.origin, (await issue()).token!);
    await a.write(flow.path + "/execution/actions", {
        operationId: id(),
        revision: item.revision,
        agreementId,
        title: "冲突处理",
        task: "标注策略",
        stop: "交付即停",
        paths,
        capability: ref,
        executor: "external",
        nodeId: node.id,
        mode: 0,
        control: "manual",
        shadow: false,
        model: null,
        dependsOn: [],
        limits,
        materials: [{ type: "git", id: checkout.id, digest: checkout.digest }],
    });
    const [{ actionId, runId, generation, authGeneration }] =
        await client.json<AvailableAction[]>("/actions");
    const { lease } = await client.json<ClaimReceipt>("/claim", {
        actionId,
        runId,
        generation,
        authGeneration,
        operationId: id(),
    });
    const source = await readFile(join(sample.source, "src/save.ts"), "utf8");
    const patch = [
        "diff --git a/src/save.ts b/src/save.ts",
        "--- a/src/save.ts",
        "+++ b/src/save.ts",
        "@@ -1,3 +1,4 @@",
        "+// Preserve the local draft on conflict.",
        ...source
            .split("\n")
            .slice(0, 3)
            .map((line) => " " + line),
        "",
    ].join("\n");
    const payload = {
        checkoutId: checkout.id,
        baseline: sample.baseline,
        patch,
    };
    const data = { lease, operationId: id(), payload };
    await rejected(await other.send("/patch", data), 404, "NOT_FOUND");
    await rejected(
        await client.send("/patch", {
            ...data,
            lease: { ...lease, authGeneration: authGeneration + 1 },
        }),
        409,
        "EXECUTION_STALE",
    );
    const receipt = await client.json<{ id: string }>("/patch", data);
    assert.deepEqual(await client.json("/patch", data), receipt);
    assert.deepEqual(
        await client.call("get_receipt", { operationId: data.operationId }),
        receipt,
    );
    await rejected(
        await client.send("/patch", {
            ...data,
            payload: { ...payload, patch: patch + "\n" },
        }),
        409,
        "IDEMPOTENCY_CONFLICT",
    );
    const done = await client.json<EventReceipt>("/events", {
        ...lease,
        ...flow.candidate(secondDraft),
        sequence: 1,
        eventId: id(),
        attachmentIds: [],
        gitRevisionId: receipt.id,
    });
    assert.equal(done.state, "submitted");
    assert.equal((await flow.read()).candidateId, null);
});

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { methodDirectory } from "../../shared/methods.ts";
import {
    executionDirectory,
    executionOverview,
    nodeRegistration,
} from "../../shared/execution.ts";
import { modelFixture } from "../support/models.ts";
import { softwareCapability } from "../../shared/hosted.ts";
import { transaction } from "../../src/write.ts";
import {
    claimAction,
    expireRuns,
    listActions,
    pollNode,
} from "../../src/execution/service.ts";
import { executionFixture } from "../support/execution.ts";
import { rejected } from "../support/identity.ts";
import { secondDraft } from "../support/delivery.ts";

const id = () => crypto.randomUUID();
async function prepare(
    t: TestContext,
    limits?: {
        budgetMicros: number;
        maxCalls: number;
        maxParallel: number;
        maxSeconds: number;
        retries: number;
    },
) {
    const f = await executionFixture(
        t,
        false,
        limits
            ? {
                  capability: {
                      permissions: ["read", "submit", "tool"],
                      metering: "gateway",
                      estimateMicros: 4,
                      limits,
                  },
                  plan: { limits },
              }
            : undefined,
    );
    const {
        a,
        b,
        c,
        doc,
        path,
        registration,
        executorId,
        available,
        runPath,
        overview,
    } = f;
    const base = path + "/methods";
    const read = async () => methodDirectory.parse(await a.read(base));
    const draft = {
        operationId: id(),
        documentId: doc.id,
        sourceRevision: doc.revision,
        version: 1,
        capabilityId: registration.id,
        contributorIds: [executorId],
        scope: "只处理标题",
        instructions: "先逐条核对",
    };
    const first = await b.write(base, draft);
    assert.deepEqual(await b.write(base, draft), first);
    await rejected(await c.send(base), 404, "NOT_FOUND");
    const approve = { operationId: id(), methodId: first.id, version: 1 };
    await rejected(await b.post(base + "/approve", approve), 403, "FORBIDDEN");
    const { runId } = await available();
    await a.write(runPath(runId) + "/commands", {
        operationId: id(),
        revision: (await overview()).actions[0].runs[0].revision,
        type: "takeback",
        reason: "重选执行者",
    });
    const plan = {
        ...f.plan,
        task: draft.instructions + "\n\n保留新编辑",
        method: { id: first.id, version: 1 },
        operationId: id(),
    };
    await rejected(
        await a.post(path + "/actions", plan),
        409,
        "EXECUTION_STALE",
    );
    await a.write(base + "/approve", approve);
    return { f, read, base, draft, plan };
}
test("M6-02f · 仅批准的固定方法可派发；离线、过期、未核准改派均不扩大权限", async (t) => {
    const { f, read, base, draft, plan } = await prepare(t);
    const { a, b, node, second, as, path, send, runPath, overview } = f;
    const initial = (await read()).methods[0];
    assert.equal(
        initial.candidates.find((n) => n.nodeId === node.id)?.reason,
        null,
    );
    assert.ok(initial.candidates.find((n) => n.nodeId === second.id)?.reason);
    await rejected(
        await a.post(path + "/actions", { ...plan, nodeId: second.id }),
        409,
        "EXECUTION_STALE",
    );
    await a.write(path + "/actions", plan);
    const claim = await f.available();
    const { lease } = await as(node, (c, p) => claimAction(c, p, claim));
    const failed = await send({
        ...lease,
        eventId: id(),
        sequence: 1,
        type: "fail",
        effects: "none",
        body: "标题未处理",
    });
    const change = {
        operationId: id(),
        revision: failed.revision,
        type: "reassign",
        reason: "换节点复核",
        executor: "node",
        nodeId: second.id,
    };
    await rejected(
        await a.post(runPath(lease.runId) + "/commands", change),
        409,
        "EXECUTION_STALE",
    );
    const feedback = {
        operationId: id(),
        runId: lease.runId,
        revision: failed.revision,
        evidence: "未完成标题",
        verdict: "rework",
    };
    await rejected(
        await a.post(base + "/feedback", { ...feedback, verdict: "useful" }),
        422,
        "INVALID_TRANSITION",
    );
    await a.write(base + "/feedback", feedback);
    const observed = (await read()).methods[0];
    assert.equal(observed.feedback[0].evidence, feedback.evidence);
    const rating = observed.candidates.find((n) => n.nodeId === node.id)!;
    assert.equal(rating.rework, 1);
    assert.equal(rating.negativeAttempts, 1);
    assert.equal(
        observed.candidates.find((n) => n.nodeId === node.id)?.failed,
        1,
    );
    await as(second, (c, p) =>
        pollNode(c, p, { capabilities: [plan.capability], active: [] }),
    );
    const preview = methodDirectory.parse(
        await a.write(base + "/replacements", {
            runId: lease.runId,
            revision: failed.revision,
        }),
    );
    assert.equal(
        preview.methods[0].candidates.find((c) => c.nodeId === second.id)
            ?.reason,
        null,
    );
    assert.equal((await overview()).actions[0].runs[0].state, "failed");
    await a.write(runPath(lease.runId) + "/commands", change);
    const queued = await f.available(second);
    assert.notEqual(queued.runId, lease.runId);
    const next = await b.write(base, {
        ...draft,
        operationId: id(),
        version: 2,
        instructions: "核对新规则",
    });
    await a.write(base + "/approve", {
        operationId: id(),
        methodId: next.id,
        version: 2,
    });
    assert.deepEqual(await as(second, listActions), []);
    await assert.rejects(
        as(second, (c, p) => claimAction(c, p, queued)),
        { code: "EXECUTION_STALE" },
    );
    assert.deepEqual((await overview()).actions[0].plan?.method, plan.method);
    assert.deepEqual((await read()).methods[0].feedback, []);
});
test("M6-02f · 推荐和实际派发都检查项目余额，不能把缺失结算当作免费", async (t) => {
    const limits = {
        budgetMicros: 8,
        maxCalls: 2,
        maxParallel: 1,
        maxSeconds: 600,
        retries: 1,
    };
    const { f, read, plan } = await prepare(t, limits);
    assert.match(
        (await read()).methods[0].candidates.find(
            (c) => c.nodeId === f.node.id,
        )!.reason!,
        /适配器/,
    );
    await rejected(
        await f.a.post(f.path + "/actions", plan),
        422,
        "INVALID_TRANSITION",
    );
    await f.a.write(`/workspaces/${f.workspaceId}/metering/budgets`, {
        operationId: id(),
        projectId: f.projectId,
        revision: 1,
        limitMicros: 4,
    });
    await rejected(
        await f.a.post(f.path + "/actions", plan),
        422,
        "BUDGET_EXHAUSTED",
    );
    await f.a.write(`/workspaces/${f.workspaceId}/metering/budgets`, {
        operationId: id(),
        projectId: f.projectId,
        revision: 2,
        limitMicros: 3,
    });

    const candidate = (await read()).methods[0].candidates.find(
        (n) => n.nodeId === f.node.id,
    )!;
    assert.match(candidate.reason!, /额度/);
    assert.equal(candidate.settledMicros, null);
    await rejected(
        await f.a.post(f.path + "/actions", plan),
        422,
        "BUDGET_EXHAUSTED",
    );
});
test("M6-02f · 方法维护人独立于约定角色，两次轮询之间撤权再加入也不复活旧租约", async (t) => {
    const f = await executionFixture(t);
    const {
        a,
        c,
        projectId,
        outsiderId,
        doc,
        registration,
        node,
        as,
        path,
        runPath,
        available,
        overview,
        send,
    } = f;
    const grant = (grant: boolean) =>
        a.write("/projects/" + projectId + "/access", {
            userId: outsiderId,
            grant,
        });
    const base = path + "/methods";
    const draft = {
        operationId: id(),
        documentId: doc.id,
        sourceRevision: doc.revision,
        version: 1,
        capabilityId: registration.id,
        contributorIds: [],
        scope: "标题",
        instructions: "检查遗漏",
    };
    await grant(true);
    const method = await c.write(base, draft);
    await a.write(base + "/approve", {
        operationId: id(),
        methodId: method.id,
        version: 1,
    });
    const original = await available();
    await a.write(runPath(original.runId) + "/commands", {
        operationId: id(),
        revision: (await overview()).actions[0].runs[0].revision,
        type: "takeback",
        reason: "先核对方法",
    });
    await a.write(path + "/actions", {
        ...f.plan,
        operationId: id(),
        task: draft.instructions,
        method: { id: method.id, version: 1 },
    });
    const input = await available();
    const { lease } = await as(node, (client, p) =>
        claimAction(client, p, input),
    );
    await grant(false);
    await rejected(await c.post(base, draft), 404, "NOT_FOUND");
    await grant(true);
    await assert.rejects(
        send({ ...lease, type: "heartbeat", sequence: 1, eventId: id() }),
        { code: "EXECUTION_STALE" },
    );
    assert.equal((await overview()).actions[0].runs[0].state, "stopping");
});
test("M6-02f · 交回不是通过，反馈必须来自可见尝试，同版不能重复计入", async (t) => {
    const { f, base, plan, read, draft } = await prepare(t);
    const { a, b, as, node, available, path, send } = f;
    await rejected(
        await b.post(base, {
            ...draft,
            operationId: id(),
            instructions: "替换同版",
        }),
        409,
        "EXECUTION_STALE",
    );
    await rejected(
        await a.post(path + "/actions", { ...plan, task: "绕开已核准步骤" }),
        409,
        "EXECUTION_STALE",
    );
    await a.write(path + "/actions", plan);
    const request = await available();
    const { lease } = await as(node, (client, p) =>
        claimAction(client, p, request),
    );
    const result = await send({
        ...lease,
        type: "submit",
        eventId: id(),
        sequence: 1,
        body: "标题无重复",
        attachmentIds: [],
        implementations: [],
    });
    const feedback = {
        runId: lease.runId,
        revision: result.revision,
        operationId: id(),
        evidence: "逐字核对无误",
        verdict: "useful",
    };
    const before = (await read()).methods[0].candidates.find(
        (c) => c.nodeId === node.id,
    )!;
    assert.equal(before.useful, 0);
    await rejected(
        await b.post(base + "/feedback", feedback),
        403,
        "FORBIDDEN",
    );
    const saved = await a.write(base + "/feedback", feedback);
    assert.deepEqual(await a.write(base + "/feedback", feedback), saved);
    await rejected(
        await a.post(base + "/feedback", { ...feedback, operationId: id() }),
        409,
        "EXECUTION_STALE",
    );
    assert.equal(
        (await read()).methods[0].candidates.find((c) => c.nodeId === node.id)
            ?.useful,
        1,
    );
    assert.equal((await f.overview()).actions[0].state, "submitted");
});
test("M6-02f · 两次拉取之间不再接受该能力，不能用已取得的编号领取", async (t) => {
    const { f, plan } = await prepare(t);
    await f.a.write(f.path + "/actions", plan);
    const request = await f.available();
    await f.as(f.node, (client, p) =>
        pollNode(client, p, { capabilities: [], active: [] }),
    );
    await assert.rejects(
        f.as(f.node, (client, p) => claimAction(client, p, request)),
        { code: "EXECUTION_STALE" },
    );
    assert.equal((await f.overview()).actions[0].state, "ready");
});
test("M6-02f · 未发给执行者的来源改版也应停止队列，释放旧写入占用", async (t) => {
    const { f, plan } = await prepare(t);
    await f.a.write(f.path + "/actions", { ...plan, materials: [] });
    const { doc } = f;
    await f.a.write("/documents/" + doc.id, {
        operationId: id(),
        base: { revision: doc.revision, digest: doc.digest },
        title: "新规则",
        body: doc.body,
    });
    await transaction(f.db.pool, expireRuns);
    const action = (await f.overview()).actions[0];
    assert.equal(action.state, "stopped");
    assert.match(action.missing.join(" "), /方法来源/);
});
test("M6-02f · 等待前置期间撤销再恢复独立维护人，自动提升与手动重排都不能复活旧行动", async (t) => {
    const f = await executionFixture(t);
    const {
        a,
        c,
        projectId,
        outsiderId,
        doc,
        registration,
        node,
        as,
        path,
        available,
        overview,
        send,
    } = f;
    const grant = (grant: boolean) =>
        a.write("/projects/" + projectId + "/access", {
            userId: outsiderId,
            grant,
        });
    const base = path + "/methods";
    await grant(true);
    const method = await c.write(base, {
        operationId: id(),
        documentId: doc.id,
        sourceRevision: doc.revision,
        version: 1,
        capabilityId: registration.id,
        contributorIds: [],
        scope: "标题",
        instructions: "检查遗漏",
    });
    await a.write(base + "/approve", {
        operationId: id(),
        methodId: method.id,
        version: 1,
    });
    const original = await available();
    const { lease } = await as(node, (client, p) =>
        claimAction(client, p, original),
    );
    const waiting = await a.write(path + "/actions", {
        ...f.plan,
        operationId: id(),
        dependsOn: [original.actionId],
        task: "检查遗漏",
        method: { id: method.id, version: 1 },
    });
    await grant(false);
    await grant(true);
    await send({
        ...lease,
        type: "submit",
        eventId: id(),
        sequence: 1,
        body: "前置完成",
        attachmentIds: [],
        implementations: [],
    });
    const result = (await overview()).actions.find((a) => a.id === waiting.id)!;
    assert.deepEqual(result.runs, []);
    assert.match(result.missing.join(" "), /授权已撤销/);
    await rejected(
        await a.post(path + "/actions/" + waiting.id + "/recheck", {
            operationId: id(),
        }),
        409,
        "EXECUTION_STALE",
    );
});
test("M6-02f · 托管补丁方法不被误标为仅维护，仍须另行核对模型和检出", async (t) => {
    const { f, draft, base, read } = await prepare(t);
    const cap = await f.a.write(f.root + "/capabilities", {
        operationId: id(),
        capability: softwareCapability,
    });
    const next = await f.b.write(base, {
        ...draft,
        operationId: id(),
        version: 2,
        capabilityId: cap.id,
    });
    await f.a.write(base + "/approve", {
        operationId: id(),
        methodId: next.id,
        version: 2,
    });
    const method = (await read()).methods.find((m) => m.id === next.id)!;
    assert.equal(method.reason, null);
    assert.deepEqual(method.candidates.map((c) => c.executor).sort(), [
        "codex",
        "omp",
    ]);
    assert.ok(method.candidates.every((c) => c.reason?.includes("检出授权")));
});
async function modelMethod(t: TestContext, reducedQuote = false) {
    const f = await modelFixture(t, { paid: true });
    const directory = executionDirectory.parse(
        await f.a.read(f.space + "/execution"),
    );
    const cap = directory.capabilities.find(
        (c) => c.definition.key === f.plan.capability.key,
    )!;
    let capabilityId = cap.id;
    if (reducedQuote) {
        const definition = { ...cap.definition, version: 2, estimateMicros: 4 };
        capabilityId = (
            await f.a.write(f.space + "/execution/capabilities", {
                operationId: id(),
                capability: definition,
            })
        ).id;
        f.plan.capability = { key: definition.key, version: 2 };
        f.plan.limits = { ...f.plan.limits, budgetMicros: 8 };
    }
    const base = f.flow.path + "/execution/methods";
    const method = await f.a.write(base, {
        operationId: id(),
        documentId: f.flow.source.documentId,
        sourceRevision: f.flow.source.revision,
        version: 1,
        capabilityId,
        contributorIds: [],
        scope: "模型复核",
        instructions: f.plan.task,
    });
    await f.a.write(base + "/approve", {
        operationId: id(),
        methodId: method.id,
        version: 1,
    });
    f.plan.method = { id: method.id, version: 1 };
    return { f, base };
}
test("M6-02f · 真实受控模型网关结算后接回，实付不消失，也不算通过", async (t) => {
    const { f, base } = await modelMethod(t);
    const view = methodDirectory.parse(await f.a.read(base)).methods[0];
    assert.match(view.reason!, /仅供维护/);
    assert.ok(
        view.candidates.length > 0 &&
            view.candidates.every(
                (c) => !c.online && c.reason?.includes("没有可用的派发入口"),
            ),
    );
    const { call, lease } = await f.channel();
    assert.equal((await call()).status, 200);
    const path = f.flow.path + "/execution";
    const current = async () =>
        executionOverview.parse(await f.a.read(path)).actions[0].runs[0];
    const commands = path + "/runs/" + lease.runId + "/commands";
    await f.a.write(commands, {
        type: "takeback",
        operationId: id(),
        revision: (await current()).revision,
        reason: "接回核对",
    });
    if ((await current()).state === "stopping")
        await f.a.write(commands, {
            type: "reconcile",
            result: "stopped",
            operationId: id(),
            revision: (await current()).revision,
            reason: "网关已关闭，结算完成",
        });
    assert.equal((await current()).state, "stopped");
    const candidate = methodDirectory
        .parse(await f.a.read(base))
        .methods[0].candidates.find((c) => c.executor === f.plan.executor)!;
    assert.equal(candidate.settlements, 1);
    assert.equal(candidate.settledMicros, 13);
    assert.equal(candidate.useful, 0);
    assert.equal(candidate.failed, 0);
});
test("M6-02f · 受控模型排队后降额至只够单次估价，原待领编号不能继续", async (t) => {
    const { f } = await modelMethod(t, true);
    const { principal } = await f.enqueue();
    const [offered] = await transaction(f.db.pool, (client) =>
        listActions(client, principal),
    );
    const { actionId, runId, generation, authGeneration } = offered;
    await f.a.write(f.space + "/metering/budgets", {
        operationId: id(),
        projectId: f.projectId,
        revision: 1,
        limitMicros: 4,
    });
    await assert.rejects(
        transaction(f.db.pool, (client) =>
            claimAction(client, principal, {
                operationId: id(),
                actionId,
                runId,
                generation,
                authGeneration,
            }),
        ),
        { code: "BUDGET_EXHAUSTED" },
    );
    assert.deepEqual(
        await transaction(f.db.pool, (client) =>
            listActions(client, principal),
        ),
        [],
    );
    assert.equal(f.received.length, 0);
});
test("M6-02f · 存量工具行动改派按剩余额度核对，不按较低的单次估价推荐", async (t) => {
    const { f, base, plan } = await prepare(t, {
        budgetMicros: 8,
        maxCalls: 2,
        maxParallel: 1,
        maxSeconds: 600,
        retries: 1,
    });
    // Reproduce the persisted shape of a method action admitted before the
    // adapter restriction. Current APIs deliberately reject its creation.
    await f.db.pool.query("update execution_actions set plan=$1 where id=$2", [
        { ...plan, operationId: f.plan.operationId },
        f.action.id,
    ]);
    const run = (await f.overview()).actions[0].runs[0];
    await f.as(f.second, (client, p) =>
        pollNode(client, p, { capabilities: [plan.capability], active: [] }),
    );
    await f.a.write(f.root.replace("/execution", "/metering/budgets"), {
        operationId: id(),
        projectId: f.projectId,
        revision: 1,
        limitMicros: 4,
    });
    const input = { runId: run.id, revision: run.revision };
    const choices = methodDirectory.parse(
        await f.a.write(base + "/replacements", input),
    );
    assert.match(
        choices.methods[0].candidates.find((c) => c.nodeId === f.second.id)!
            .reason!,
        /额度/,
    );
    await rejected(
        await f.a.post(f.runPath(run.id) + "/commands", {
            revision: run.revision,
            type: "reassign",
            operationId: id(),
            reason: "改派",
            nodeId: f.second.id,
            executor: "node",
        }),
        422,
        "BUDGET_EXHAUSTED",
    );
    assert.equal((await f.overview()).actions[0].runs[0].id, run.id);
});
for (const revokeTarget of [false, true]) {
    test(
        "M6-02f · 改派后撤销再授权" +
            (revokeTarget ? "当前签发人必须锁定行动" : "原签发人不影响接任者"),
        async (t) => {
            const { f, plan } = await prepare(t);
            const {
                a,
                c,
                as,
                projectId,
                outsiderId,
                workspaceId,
                node,
                db,
                grant,
                path,
                available,
                overview,
                send,
                runPath,
            } = f;
            const access = (grant: boolean) =>
                a.write("/projects/" + projectId + "/access", {
                    userId: outsiderId,
                    grant,
                });
            await access(true);
            // Isolated second issuer, unrelated to method and agreement roles.
            await db.pool.query(
                "update members set role='owner' where workspace_id=$1 and user_id=$2",
                [workspaceId, outsiderId],
            );
            const issued = nodeRegistration.parse(
                await c.write(f.root + "/nodes", {
                    ...grant,
                    name: "独立签发",
                    operationId: id(),
                }),
            );
            const original = revokeTarget ? node : issued;
            const target = revokeTarget ? issued : node;
            await as(issued, listActions);
            await a.write(path + "/actions", { ...plan, nodeId: original.id });
            const first = await available(original);
            const { lease } = await as(original, (client, p) =>
                claimAction(client, p, first),
            );
            const failed = await send(
                {
                    ...lease,
                    eventId: id(),
                    sequence: 1,
                    type: "fail",
                    effects: "none",
                    body: "未完成",
                },
                original,
            );
            await a.write(runPath(lease.runId) + "/commands", {
                type: "reassign",
                operationId: id(),
                revision: failed.revision,
                nodeId: target.id,
                executor: "node",
                reason: "改派",
            });
            const next = await available(target);
            const { lease: current } = await as(target, (client, p) =>
                claimAction(client, p, next),
            );
            await access(false);
            await access(true);
            await transaction(db.pool, expireRuns);
            const action = (await overview()).actions.find(
                (action) => action.id === first.actionId,
            )!;
            assert.equal(action.runs[0].nodeId, target.id);
            if (revokeTarget) {
                assert.match(action.missing.join(" "), /授权已撤销/);
                assert.equal(action.runs[0].state, "stopping");
            } else {
                assert.deepEqual(action.missing, []);
                const result = await send(
                    {
                        ...current,
                        type: "heartbeat",
                        eventId: id(),
                        sequence: 1,
                    },
                    target,
                );
                assert.equal(result.state, "claimed");
            }
        },
    );
}
test("M6-02f · 打开采纳与答复确认后前置方法换版，两个旧确认均不能写入", async (t) => {
    const { f, base, draft, plan } = await prepare(t);
    const {
        a,
        b,
        node,
        as,
        path,
        send,
        available,
        flow,
        item,
        overview,
        runPath,
    } = f;
    async function start(input: typeof f.plan) {
        await a.write(path + "/actions", input);
        const offer = await available();
        const { lease } = await as(node, (client, p) =>
            claimAction(client, p, offer),
        );
        return lease;
    }
    const first = await start(plan);
    await send({
        ...first,
        ...flow.candidate(secondDraft),
        eventId: id(),
        sequence: 1,
        attachmentIds: [],
    });
    const dependent = {
        ...f.plan,
        dependsOn: [first.actionId],
        operationId: id(),
    };
    const submitted = await start(dependent);
    await send({
        ...submitted,
        ...flow.candidate(secondDraft),
        eventId: id(),
        sequence: 1,
        attachmentIds: [],
    });
    const pending = await start({ ...dependent, operationId: id() });
    const asked = await send({
        ...pending,
        type: "ask",
        eventId: id(),
        sequence: 1,
        body: "仍按原约定执行吗？",
    });
    const before = await overview();
    for (const actionId of [pending.actionId, submitted.actionId])
        assert.deepEqual(
            before.actions.find((a) => a.id === actionId)!.missing,
            [],
        );
    const adoption = { revision: item.revision, operationId: id() };
    const answer = {
        type: "answer",
        revision: asked.revision,
        reason: "按原约定执行",
        operationId: id(),
    };
    const next = await b.write(base, {
        ...draft,
        version: 2,
        instructions: "切换核对依据",
        operationId: id(),
    });
    await a.write(base + "/approve", {
        methodId: next.id,
        version: 2,
        operationId: id(),
    });
    await rejected(
        await b.post(runPath(submitted.runId) + "/adopt", adoption),
        409,
        "EXECUTION_STALE",
    );
    await rejected(
        await a.post(runPath(pending.runId) + "/commands", answer),
        409,
        "EXECUTION_STALE",
    );
    assert.deepEqual((await flow.read()).candidates, item.candidates);
    const after = await overview();
    assert.equal(
        after.actions.find((a) => a.id === pending.actionId)!.runs[0].answered,
        false,
    );
    assert.equal(
        after.actions.find((a) => a.id === submitted.actionId)!.state,
        "submitted",
    );
});
test("M6-02f · 待核准时独立贡献者失权，目录提示换版，选人名单同步更新且不影响已核准版", async (t) => {
    const { f, draft, base, read } = await prepare(t);
    const { a, b, outsiderId, projectId } = f;
    const access = (grant: boolean) =>
        a.write("/projects/" + projectId + "/access", {
            userId: outsiderId,
            grant,
        });
    await access(true);
    const pending = await b.write(base, {
        ...draft,
        version: 2,
        operationId: id(),
        contributorIds: [outsiderId],
    });
    assert.equal((await read()).methods[0].approvable, true);
    await access(false);
    const current = await read();
    assert.equal(
        current.members.some((m) => m.id === outsiderId),
        false,
    );
    assert.equal(current.methods[0].approvable, false);
    assert.match(current.methods[0].reason!, /贡献者.*提交新版/);
    await rejected(
        await a.post(base + "/approve", {
            methodId: pending.id,
            version: 2,
            operationId: id(),
        }),
        404,
        "NOT_FOUND",
    );
    assert.equal(current.methods[1].reason, null);
    const replacement = await b.write(base, {
        ...draft,
        version: 3,
        operationId: id(),
    });
    assert.equal((await read()).methods[0].approvable, true);
    await a.write(base + "/approve", {
        methodId: replacement.id,
        version: 3,
        operationId: id(),
    });
    assert.equal((await read()).methods[0].reason, null);
});
for (const change of ["来源改版", "核准新版"] as const) {
    test(
        "M6-02f · 前置方法" + change + "释放后继占用，已提交证据仍可反馈",
        async (t) => {
            const { f, base, plan, draft, read } = await prepare(t);
            const { a, b, node, as, path, doc, send, overview, available, db } =
                f;
            const first = await a.write(path + "/actions", {
                ...plan,
                materials: [],
            });
            const offered = await available();
            const { lease } = await as(node, (client, p) =>
                claimAction(client, p, offered),
            );
            const submitted = await send({
                ...lease,
                type: "submit",
                eventId: id(),
                sequence: 1,
                body: "已核对",
                attachmentIds: [],
                implementations: [],
            });
            const dependent = await a.write(path + "/actions", {
                ...f.plan,
                operationId: id(),
                materials: [],
                dependsOn: [first.id],
            });
            const waiting = await a.write(path + "/actions", {
                ...plan,
                operationId: id(),
                materials: [],
                dependsOn: [dependent.id],
            });
            assert.equal(
                (await overview()).actions.find((r) => r.id === dependent.id)
                    ?.state,
                "ready",
            );
            if (change === "来源改版")
                await a.write("/documents/" + doc.id, {
                    operationId: id(),
                    base: { revision: doc.revision, digest: doc.digest },
                    title: "新版规范",
                    body: doc.body,
                });
            else {
                const v2 = await b.write(base, {
                    ...draft,
                    operationId: id(),
                    version: 2,
                    instructions: "新核准规则",
                });
                await a.write(base + "/approve", {
                    operationId: id(),
                    methodId: v2.id,
                    version: 2,
                });
            }
            await transaction(db.pool, expireRuns);
            const { actions } = await overview();
            const stopped = actions.find((r) => r.id === dependent.id)!;
            assert.equal(stopped.state, "stopped");
            assert.match(stopped.missing.join(" "), /前置行动的方法已失效/);
            const reason = change === "来源改版" ? /方法来源/ : /新核准版/;
            for (const action of [first, waiting])
                assert.match(
                    actions.find((r) => r.id === action.id)!.missing.join(" "),
                    reason,
                );
            assert.equal(
                actions.find((r) => r.id === first.id)?.state,
                "submitted",
            );
            await a.write(base + "/feedback", {
                operationId: id(),
                runId: lease.runId,
                revision: submitted.revision,
                verdict: "useful",
                evidence: "旧版依据可复查",
            });
            assert.equal(
                (await read()).methods.find((m) => m.id === plan.method.id)
                    ?.feedback[0].evidence,
                "旧版依据可复查",
            );
        },
    );
}

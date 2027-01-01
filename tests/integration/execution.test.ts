import assert from "node:assert/strict";
import { test } from "node:test";
import { inboxSnapshot } from "../../shared/inbox.ts";
import { disable } from "../../src/execution/control.ts";
import {
    executionDirectory,
    nodeRegistration,
    runEvent,
} from "../../shared/execution.ts";
import type { Receipt } from "../../shared/items.ts";
import {
    cancelRun,
    claimAction,
    expireRuns,
    executionTransaction,
    getReceipt,
    getRun,
    listActions,
    pollNode,
} from "../../src/execution/service.ts";
import { transaction } from "../../src/write.ts";
import { rejected } from "../support/identity.ts";
import { firstDraft, secondDraft } from "../support/delivery.ts";
import { executionFixture as fixture } from "../support/execution.ts";

const id = () => crypto.randomUUID();

test("S08 · 长等待续租既不能绕过答复，也不能丢掉已确认的答复", async (t) => {
    const { a, b, item, as, node, available, send, runPath } = await fixture(t);
    const input = await available();
    const { lease } = await as(node, (c, p) => claimAction(c, p, input));
    const inbox = "/workspaces/" + item.workspaceId + "/inbox";
    async function subscribe() {
        const { epoch, cursor, stamp } = inboxSnapshot.parse(
            await a.read(inbox + "?view=questions"),
        );
        return a.send(
            inbox + "/events?" + new URLSearchParams({ epoch, cursor, stamp }),
            { signal: AbortSignal.timeout(5000) },
        );
    }
    const newRequest = await subscribe();
    const ask = await send({
        ...lease,
        type: "ask",
        body: "要保留本地草稿吗？",
        sequence: 1,
        eventId: id(),
    });
    const wait = await send({
        ...lease,
        type: "heartbeat",
        sequence: 2,
        eventId: id(),
    });
    assert.equal(wait.state, "waiting");
    const requests = async (user: typeof a) =>
        inboxSnapshot
            .parse(
                await user.read(
                    "/workspaces/" + item.workspaceId + "/inbox?view=questions",
                ),
            )
            .entries.filter((row) => row.hash === "execution-" + item.id)
            .map((row) => row.label);
    assert.match(await newRequest.text(), /event: invalidate/);
    assert.deepEqual(await requests(a), ["待答复执行者"]);
    const removed = await subscribe();
    assert.deepEqual(await requests(b), []);
    await assert.rejects(
        send({ ...lease, type: "continue", sequence: 3, eventId: id() }),
        { status: 422 },
    );
    await a.write(runPath(lease.runId) + "/commands", {
        revision: ask.revision,
        type: "answer",
        operationId: id(),
        reason: "保留草稿",
    });
    await send({ ...lease, type: "heartbeat", sequence: 3, eventId: id() });
    assert.match(await removed.text(), /event: invalidate/);
    assert.deepEqual(await requests(a), []);
    const resumed = await send({
        ...lease,
        type: "continue",
        sequence: 4,
        eventId: id(),
    });
    assert.equal(resumed.state, "running");
});

test("S09 付费行动新建、依赖排队和领取分别核对空间与项目余额", async (t) => {
    const limits = {
        budgetMicros: 10,
        maxCalls: 2,
        maxSeconds: 600,
        maxParallel: 1,
        retries: 1,
    };
    const {
        a,
        node,
        available,
        as,
        plan,
        action,
        path,
        workspaceId,
        projectId,
        send,
        overview,
        flow,
    } = await fixture(t, false, {
        capability: {
            permissions: ["read", "tool", "submit"],
            metering: "gateway",
            estimateMicros: 4,
            limits,
        },
        plan: { limits },
    });
    const change = (
        scope: string | null,
        revision: number,
        limitMicros: number,
    ) =>
        a.write(`/workspaces/${workspaceId}/metering/budgets`, {
            operationId: id(),
            projectId: scope,
            revision,
            limitMicros,
        });
    const first = await available();
    const dependent = {
        ...plan,
        operationId: id(),
        dependsOn: [action.id],
    };
    await change(null, 1, 3);
    await rejected(
        await a.post(path + "/actions", dependent),
        422,
        "BUDGET_EXHAUSTED",
    );
    await change(null, 2, 4);
    const waiting = await a.write(path + "/actions", dependent);
    await change(projectId, 1, 3);
    assert.deepEqual(await as(node, listActions), []);
    await assert.rejects(
        as(node, (c, p) => claimAction(c, p, first)),
        {
            code: "BUDGET_EXHAUSTED",
        },
    );
    await change(projectId, 2, 4);
    const { lease } = await as(node, (c, p) => claimAction(c, p, first));
    await change(projectId, 3, 0);
    await send({
        ...lease,
        ...flow.candidate(secondDraft),
        sequence: 1,
        eventId: id(),
        attachmentIds: [],
    });
    const next = (await overview()).actions.find((v) => v.id === waiting.id)!;
    assert.equal(next.state, "waiting");
    assert.deepEqual(next.runs, []);
    const recheck = path + "/actions/" + waiting.id + "/recheck";
    await rejected(
        await a.post(recheck, { operationId: id() }),
        422,
        "BUDGET_EXHAUSTED",
    );
    await change(projectId, 4, 4);
    const input = { operationId: id() };
    const receipt = await a.write(recheck, input);
    assert.deepEqual(await a.write(recheck, input), receipt);
    assert.equal((await available()).actionId, waiting.id);
    assert.equal(
        (await overview()).actions.find((v) => v.id === waiting.id)?.runs
            .length,
        1,
    );
});

test("S09 同一待办并发领取、丢响应重放、乱序、问答、依赖转就绪与人工采纳", async (t) => {
    const {
        a,
        b,
        c,
        db,
        node,
        second,
        registration,
        capability,
        as,
        send,
        available,
        overview,
        runPath,
        flow,
        item,
        plan,
        action,
        path,
        root,
    } = await fixture(t);
    const directory = executionDirectory.parse(await b.read(root));
    assert.equal(directory.canManage, false);
    assert.equal(directory.capabilities[0].id, registration.id);
    assert.deepEqual(executionDirectory.parse(await c.read(root)).nodes, []);
    await rejected(await c.send(path), 404, "NOT_FOUND");
    await rejected(
        await a.post(root + "/capabilities", { operationId: id(), capability }),
        409,
        "CAPABILITY_FROZEN",
    );
    assert.deepEqual(await a.write(path + "/actions", plan), action);
    await rejected(
        await a.post(path + "/actions", { ...plan, operationId: id() }),
        422,
        "INVALID_TRANSITION",
    );
    const dependency = await a.write(path + "/actions", {
        ...plan,
        title: "再核对",
        operationId: id(),
        dependsOn: [action.id],
    });
    assert.equal((await overview()).actions[0].state, "waiting");
    assert.deepEqual(await as(second, listActions), []);
    const request = await available();
    const requests = [request, { ...request, operationId: id() }];
    const claims = await Promise.allSettled(
        requests.map((data) =>
            as(node, (client, p) => claimAction(client, p, data)),
        ),
    );
    const index = claims.findIndex((c) => c.status === "fulfilled");
    assert.ok(index >= 0, JSON.stringify(claims));
    const won = claims[index];
    assert.equal(won.status, "fulfilled");
    const lost = claims[1 - index];
    assert.equal(lost.status, "rejected");
    assert.equal(lost.reason.status, 409);
    const { lease } = won.value;
    assert.deepEqual(
        await as(node, (client, p) => claimAction(client, p, requests[index])),
        won.value,
    );
    assert.deepEqual(
        await as(node, (client, p) =>
            getReceipt(client, p, { operationId: requests[index].operationId }),
        ),
        won.value,
    );
    await assert.rejects(
        as(second, (client, p) => getRun(client, p, { runId: lease.runId })),
        { status: 404 },
    );
    const heartbeat = {
        ...lease,
        eventId: id(),
        sequence: 1,
        type: "heartbeat" as const,
    };
    const renewed = await send(heartbeat);
    assert.deepEqual(await send(heartbeat), renewed);
    await assert.rejects(send({ ...heartbeat, sequence: 2 }), { status: 409 });
    await assert.rejects(send({ ...heartbeat, eventId: id(), sequence: 3 }), {
        status: 409,
    });
    const ask = await send({
        ...lease,
        type: "ask",
        eventId: id(),
        sequence: 2,
        body: "有新编辑时保留什么？",
    });
    assert.equal(ask.state, "waiting");
    const resume = {
        ...lease,
        type: "continue" as const,
        eventId: id(),
        sequence: 3,
    };
    await assert.rejects(send(resume), { status: 422 });
    const command = runPath(lease.runId) + "/commands";
    const answer = {
        revision: ask.revision,
        type: "answer",
        operationId: id(),
        reason: "保留本地草稿，显示冲突",
    };
    await rejected(await b.post(command, answer), 403, "FORBIDDEN");
    await a.write(command, answer);
    const status = await as(node, (client, p) =>
        getRun(client, p, { runId: lease.runId, after: ask.revision }),
    );
    assert.deepEqual(
        status.events.map((e) => e.payload),
        [answer],
    );
    assert.equal(status.materials[0].id, flow.source.documentId);
    assert.equal((await send(resume)).state, "running");
    const submit = {
        ...lease,
        ...flow.candidate(secondDraft),
        sequence: 4,
        eventId: id(),
        attachmentIds: [],
    };
    assert.equal(
        runEvent.safeParse({ ...submit, type: "accept" }).success,
        false,
    );
    await assert.rejects(send({ ...submit, attachmentIds: [id()] }), {
        status: 422,
    });
    const result = await send(submit);
    assert.equal(result.state, "submitted");
    assert.deepEqual(await send(submit), result);
    assert.deepEqual(
        await as(node, (client, p) =>
            getReceipt(client, p, { eventId: submit.eventId }),
        ),
        result,
    );
    assert.equal((await available()).actionId, dependency.id);
    assert.deepEqual(await flow.read(), item);
    const adopt = { revision: item.revision, operationId: id() };
    const adoption = runPath(lease.runId) + "/adopt";
    await rejected(await a.post(adoption, adopt), 403, "FORBIDDEN");
    const saved = await b.write(adoption, adopt);
    assert.deepEqual(await b.write(adoption, adopt), saved);
    const updated = await flow.read();
    assert.equal(updated.candidates[0].body, secondDraft);
    assert.equal(updated.status, "working");
    assert.equal(updated.acceptedId, null);
    assert.deepEqual(updated.rounds, []);
    const { rows } = await db.pool.query(
        `select a.details from audit a join outbox o on o.audit_id=a.id where a.operation_id=$1`,
        [submit.eventId],
    );
    assert.equal(rows.length, 1);
    assert.equal(JSON.stringify(rows).includes(secondDraft), false);
});

test("S08 过期失联不能直接重派；旧确认不能重启；接回后保留人工版本和旧检查点", async (t) => {
    const {
        a,
        b,
        db,
        node,
        second,
        as,
        send,
        available,
        overview,
        runPath,
        flow,
    } = await fixture(t);
    const initial = await available();
    const { lease } = await as(node, (client, p) =>
        claimAction(client, p, initial),
    );
    const checkpoint = {
        ...lease,
        sequence: 1,
        eventId: id(),
        type: "progress" as const,
        progress: "已核对原操作",
        blockers: "",
        next: "补充 AC2",
    };
    await send(checkpoint);
    await db.pool.query(
        "update execution_runs set expires_at=clock_timestamp()-interval '1 second' where id=$1",
        [lease.runId],
    );
    await assert.rejects(
        send({ ...lease, type: "heartbeat", sequence: 2, eventId: id() }),
        { status: 409 },
    );
    await transaction(db.pool, expireRuns);
    const stopped = (await overview()).actions[0].runs[0];
    assert.equal(stopped.state, "stopping");
    assert.deepEqual(
        (
            await as(node, (client, p) =>
                pollNode(client, p, { capabilities: [], active: [lease] }),
            )
        ).stop,
        [lease.runId],
    );
    const commands = runPath(lease.runId) + "/commands";
    const reassign = {
        type: "reassign",
        revision: stopped.revision,
        nodeId: second.id,
        operationId: id(),
        reason: "换到备用机",
    };
    await rejected(await a.post(commands, reassign), 422, "INVALID_TRANSITION");
    await assert.rejects(
        send({
            ...lease,
            type: "stopped",
            authGeneration: stopped.authGeneration,
            eventId: id(),
            sequence: 2,
            body: "退出",
        }),
        { status: 409 },
    );
    const confirmed = await send({
        ...lease,
        type: "stopped",
        eventId: id(),
        sequence: 2,
        body: "进程已退出，无订单",
        effects: "none",
    });
    const replacement = await a.write(commands, {
        ...reassign,
        revision: confirmed.revision,
    });
    const next = await available(second);
    assert.equal(next.generation, lease.generation + 1);
    assert.equal(next.runId, replacement.id);
    const other = await as(second, (client, p) => claimAction(client, p, next));
    const late = {
        ...lease,
        ...flow.candidate(firstDraft),
        eventId: id(),
        sequence: 3,
        attachmentIds: [],
    };
    assert.equal((await send(late)).isolated, true);
    const current = (await overview()).actions[0].runs[0];
    assert.equal(current.state, "claimed");
    await a.write(runPath(current.id) + "/commands", {
        operationId: id(),
        revision: current.revision,
        type: "takeback",
        reason: "由我接回",
    });
    const edited = await flow.send(b, flow.candidate(secondDraft));
    assert.equal(
        (
            await send(
                { ...late, ...other.lease, eventId: id(), sequence: 1 },
                second,
            )
        ).isolated,
        true,
    );
    assert.deepEqual(await flow.read(), edited);
    await assert.rejects(
        send({ ...late, ...other.lease, eventId: id(), sequence: 1 }, second),
        { status: 409 },
    );
    const [newRun, oldRun] = (await overview()).actions[0].runs;
    assert.equal(newRun.state, "stopping");
    assert.equal(newRun.events.at(-1)?.isolated, true);
    assert.deepEqual(
        oldRun.events.find((e) => e.kind === "progress")?.payload,
        checkpoint,
    );
    assert.equal(oldRun.events.at(-1)?.isolated, true);
    assert.equal(newRun.sequence, 1);
    const acknowledged = await send(
        {
            ...other.lease,
            eventId: id(),
            type: "stopped",
            body: "已退出，待查下游",
            sequence: 2,
            effects: "unknown",
        },
        second,
    );
    assert.equal(acknowledged.state, "review");
    await rejected(
        await b.post(runPath(current.id) + "/adopt", {
            revision: edited.revision,
            operationId: id(),
        }),
        422,
        "INVALID_TRANSITION",
    );
});

test("S09 失败重试换代，迟到的旧领取与伪造授权均拒绝，取消和吊销后不能恢复", async (t) => {
    const { a, node, as, send, available, runPath, plan, path, root } =
        await fixture(t);
    for (const change of [
        { mode: 1 },
        { control: "strict" },
        { executor: "omp" },
        { limits: { ...plan.limits, budgetMicros: 1 } },
    ])
        await rejected(
            await a.post(path + "/actions", {
                ...plan,
                ...change,
                operationId: id(),
            }),
            422,
            "INVALID_TRANSITION",
        );
    await rejected(
        await a.post(path + "/actions", {
            ...plan,
            operationId: id(),
            materials: [{ ...plan.materials[0], digest: "0".repeat(64) }],
        }),
        409,
        "EXECUTION_STALE",
    );
    const first = await available();
    const { lease } = await as(node, (client, p) =>
        claimAction(client, p, first),
    );
    const failed = await send({
        ...lease,
        eventId: id(),
        sequence: 1,
        type: "fail",
        body: "无外部调用，离线检查未通过",
        effects: "none",
    });
    const retry = {
        operationId: id(),
        revision: failed.revision,
        type: "retry",
        reason: "修复离线校验器",
    };
    await a.write(runPath(first.runId) + "/commands", retry);
    await assert.rejects(
        as(node, (client, p) =>
            claimAction(client, p, { ...first, operationId: id() }),
        ),
        { status: 409 },
    );
    const request = await available();
    const second = await as(node, (client, p) =>
        claimAction(client, p, request),
    );
    const input = {
        ...second.lease,
        operationId: id(),
        reason: "取消当前领取",
    };
    const cancelled = await as(node, (client, p) =>
        cancelRun(client, p, input),
    );
    assert.equal(cancelled.state, "stopping");
    assert.deepEqual(
        await as(node, (client, p) =>
            getReceipt(client, p, { operationId: input.operationId }),
        ),
        cancelled,
    );
    const commands = runPath(request.runId) + "/commands";
    const resolved = await a.write<Receipt>(commands, {
        operationId: id(),
        revision: cancelled.revision,
        type: "reconcile",
        result: "stopped",
        reason: "线下核对已退出，未发出外部请求",
    });
    await rejected(
        await a.post(commands, {
            ...retry,
            operationId: id(),
            revision: resolved.revision,
        }),
        422,
        "INVALID_TRANSITION",
    );
    await a.write(root + "/nodes/" + node.id + "/disable", {
        operationId: id(),
    });
    await assert.rejects(
        as(node, (client, p) =>
            getReceipt(client, p, { operationId: input.operationId }),
        ),
        { status: 401 },
    );
});

test("AC3 撤回项目权限禁止重放，停用后旧代次失效且签署保持为空", async (t) => {
    const {
        a,
        b,
        node,
        as,
        send,
        available,
        projectId,
        executorId,
        registration,
        root,
        path,
        flow,
        overview,
    } = await fixture(t);
    const request = await available();
    const { lease } = await as(node, (client, p) =>
        claimAction(client, p, request),
    );
    const progress = {
        ...lease,
        eventId: id(),
        sequence: 1,
        type: "progress" as const,
        progress: "保存回执",
        next: "核对原操作编号",
        blockers: "",
    };
    await send(progress);
    await a.write("/projects/" + projectId + "/access", {
        userId: executorId,
        grant: false,
    });
    await rejected(await b.send(path), 404, "NOT_FOUND");
    await assert.rejects(
        as(node, (client, p) =>
            getReceipt(client, p, { operationId: request.operationId }),
        ),
        { status: 404 },
    );
    await assert.rejects(send(progress), { status: 404 });
    const poll = await as(node, (client, p) =>
        pollNode(client, p, { active: [lease], capabilities: [] }),
    );
    assert.deepEqual(poll.stop, [lease.runId]);
    const revoked = (await overview()).actions[0].runs[0];
    assert.equal(revoked.state, "stopping");
    assert.equal(revoked.authGeneration, lease.authGeneration + 1);
    await a.write("/projects/" + projectId + "/access", {
        userId: executorId,
        grant: true,
    });
    await assert.rejects(
        send({ ...lease, type: "heartbeat", eventId: id(), sequence: 2 }),
        { status: 409 },
    );
    const status = await as(node, (client, p) =>
        getRun(client, p, { runId: lease.runId }),
    );
    assert.equal(status.state, "stopping");
    assert.equal(status.plan, null);
    assert.deepEqual(status.materials, []);
    assert.deepEqual(status.events, []);
    await a.write(root + "/capabilities/" + registration.id + "/disable", {
        operationId: id(),
    });
    await assert.rejects(
        send({ ...lease, type: "heartbeat", eventId: id(), sequence: 2 }),
        { status: 409 },
    );
    assert.equal((await overview()).actions[0].runs[0].state, "stopping");
    const ack = await send({
        ...lease,
        type: "stopped",
        eventId: id(),
        sequence: 2,
        body: "停止成功",
        effects: "none",
    });
    assert.equal(ack.state, "stopped");
    const item = await flow.read();
    assert.equal(item.candidateId, null);
    assert.deepEqual(item.rounds, []);
});

test("未派发先接回不虚构租约，恢复代次不能恢复旧凭据或重新派发", async (t) => {
    const { a, db, node, runPath, overview, as, available } = await fixture(t);
    const { runId } = await available();
    const command = runPath(runId) + "/commands";
    const stopped = await a.write<Receipt>(command, {
        operationId: id(),
        revision: 1,
        type: "pause",
        reason: "先核对交接范围",
    });
    assert.equal((await overview()).actions[0].runs[0].state, "stopped");
    const retry = await a.write(command, {
        operationId: id(),
        revision: stopped.revision,
        type: "retry",
        reason: "仍由原节点处理",
    });
    assert.notEqual(retry.id, runId);
    await db.pool.query("update installation set generation=generation+1");
    await assert.rejects(as(node, listActions), { status: 401 });
    await transaction(db.pool, expireRuns);
    const result = await db.pool.query(
        "select state from execution_runs where id=$1",
        [retry.id],
    );
    assert.equal(result.rows[0].state, "stopped");
});

test("S09 失权心跳拒绝也撤销旧代次，不靠额外读取触发停止", async (t) => {
    const {
        a,
        node,
        as,
        send,
        available,
        projectId,
        executorId,
        overview,
        db,
    } = await fixture(t);
    const request = await available();
    const { lease } = await as(node, (client, p) =>
        claimAction(client, p, request),
    );
    const access = (grant: boolean) =>
        a.write("/projects/" + projectId + "/access", {
            userId: executorId,
            grant,
        });
    await access(false);
    const heartbeat = {
        ...lease,
        type: "heartbeat" as const,
        eventId: id(),
        sequence: 1,
    };
    await assert.rejects(send(heartbeat), { status: 409 });
    await access(true);
    await assert.rejects(send(heartbeat), { status: 409 });
    const run = (await overview()).actions[0].runs[0];
    assert.equal(run.state, "stopping");
    assert.equal(run.sequence, 0);
    assert.equal(run.authGeneration, lease.authGeneration + 1);
    const { rows } = await db.pool.query(
        "select operation_id from execution_receipts where run_id=$1",
        [run.id],
    );
    assert.deepEqual(rows, [{ operation_id: request.operationId }]);
    const ack = await send({
        ...lease,
        eventId: id(),
        sequence: 1,
        type: "stopped",
        body: "已退出，外部结果未知",
    });
    assert.equal(ack.state, "review");
});

test("S08 未决失败阻断改派和其他写入；核对完毕方可释放或重试，排队耗尽期限也要停止", async (t) => {
    const {
        a,
        node,
        second,
        as,
        send,
        available,
        runPath,
        path,
        plan,
        overview,
        db,
    } = await fixture(t);
    const first = await available();
    const { lease } = await as(node, (client, p) =>
        claimAction(client, p, first),
    );
    const failed = await send({
        ...lease,
        type: "fail",
        sequence: 1,
        eventId: id(),
        body: "无法核实下游是否执行",
    });
    assert.equal(failed.state, "review");
    const commands = runPath(first.runId) + "/commands";
    const retry = {
        revision: failed.revision,
        operationId: id(),
        type: "retry",
        reason: "再次处理",
    };
    await rejected(await a.post(commands, retry), 422, "INVALID_TRANSITION");
    await rejected(
        await a.post(commands, {
            ...retry,
            type: "reassign",
            operationId: id(),
            nodeId: second.id,
        }),
        422,
        "INVALID_TRANSITION",
    );
    const replace = { ...plan, operationId: id() };
    await rejected(
        await a.post(path + "/actions", replace),
        422,
        "INVALID_TRANSITION",
    );
    const proof = {
        revision: failed.revision,
        type: "reconcile",
        result: "stopped",
        reason: "原执行器已停止，下游凭原操作确认没有写入",
        operationId: id(),
    };
    const cleared = await a.write<Receipt>(commands, proof);
    assert.deepEqual(await a.write(commands, proof), cleared);
    const retried = await a.write(commands, {
        ...retry,
        revision: cleared.revision,
    });
    await db.pool.query(
        "update execution_runs set deadline=clock_timestamp()-interval '1 second' where id=$1",
        [retried.id],
    );
    assert.deepEqual(await as(node, listActions), []);
    await transaction(db.pool, expireRuns);
    const run = (await overview()).actions[0].runs[0];
    assert.equal(run.id, retried.id);
    assert.equal(run.state, "stopped");
    await a.write(path + "/actions", replace);
    assert.notEqual((await available()).runId, retried.id);
});

test("S08 负责人标记待复核后再释放；声明未知的旧停止回执不能重试", async (t) => {
    const { a, node, as, available, runPath, path, plan, overview } =
        await fixture(t);
    const first = await available();
    const { lease } = await as(node, (client, p) =>
        claimAction(client, p, first),
    );
    const cancel = await as(node, (client, p) =>
        cancelRun(client, p, {
            ...lease,
            operationId: id(),
            reason: "下游断线",
        }),
    );
    const commands = runPath(first.runId) + "/commands";
    const review = await a.write<Receipt>(commands, {
        type: "reconcile",
        operationId: id(),
        revision: cancel.revision,
        reason: "需要查单",
        result: "review",
    });
    assert.equal((await overview()).actions[0].state, "review");
    await rejected(
        await a.post(commands, {
            type: "retry",
            operationId: id(),
            revision: review.revision,
            reason: "重发",
        }),
        422,
        "INVALID_TRANSITION",
    );
    await a.write(commands, {
        type: "reconcile",
        operationId: id(),
        revision: review.revision,
        reason: "核对原单，已完成，无其他副作用",
        result: "stopped",
    });
    await a.write(path + "/actions", { ...plan, operationId: id() });
});

test("S09 同范围后继串行，前项失败、排队节点停用和排队到期分别唤醒下一项", async (t) => {
    const {
        a,
        node,
        second,
        as,
        send,
        available,
        flow,
        path,
        plan,
        action,
        root,
        db,
        grant,
    } = await fixture(t);
    const third = nodeRegistration.parse(
        await a.write(root + "/nodes", {
            ...grant,
            name: "第三台",
            operationId: id(),
        }),
    );
    const siblings = [];
    for (const target of [node, second, third, node])
        siblings.push(
            await a.write(path + "/actions", {
                ...plan,
                nodeId: target.id,
                operationId: id(),
                dependsOn: [action.id],
            }),
        );
    const first = await available();
    const { lease } = await as(node, (client, p) =>
        claimAction(client, p, first),
    );
    await send({
        ...lease,
        ...flow.candidate(firstDraft),
        sequence: 1,
        eventId: id(),
        attachmentIds: [],
    });
    assert.deepEqual(await as(second, listActions), []);
    const next = await available();
    assert.equal(next.actionId, siblings[0].id);
    const claimed = await as(node, (client, p) => claimAction(client, p, next));
    await send({
        ...claimed.lease,
        type: "fail",
        effects: "none",
        body: "仅在本地检查，无外部影响",
        sequence: 1,
        eventId: id(),
    });
    assert.equal((await available(second)).actionId, siblings[1].id);
    await a.write(root + "/nodes/" + second.id + "/disable", {
        operationId: id(),
    });
    assert.equal((await available(third)).actionId, siblings[2].id);
    await db.pool.query(
        "update execution_nodes set expires_at=clock_timestamp() where id=$1",
        [third.id],
    );
    await transaction(db.pool, expireRuns);
    assert.equal((await available()).actionId, siblings[3].id);
});

test("AC2 文档另行改版后迟交只进隔离，重放不消耗序号、不外发旧材料", async (t) => {
    const { a, node, as, send, available, flow, doc, item, overview } =
        await fixture(t);
    const first = await available();
    const { lease } = await as(node, (client, p) =>
        claimAction(client, p, first),
    );
    await a.write("/documents/" + doc.id, {
        operationId: id(),
        base: { revision: doc.revision, digest: doc.digest },
        title: "另行修改的规范",
        body: doc.body,
    });
    assert.equal((await flow.read()).revision, item.revision);
    const late = {
        ...lease,
        ...flow.candidate(firstDraft),
        sequence: 1,
        eventId: id(),
        attachmentIds: [],
    };
    const result = await send(late);
    assert.equal(result.isolated, true);
    assert.deepEqual(await send(late), result);
    assert.deepEqual(
        await as(node, (client, p) =>
            getReceipt(client, p, { eventId: late.eventId }),
        ),
        result,
    );
    const run = (await overview()).actions[0].runs[0];
    assert.equal(run.sequence, 1);
    assert.equal(run.events.filter((e) => e.isolated).length, 1);
    await assert.rejects(send({ ...late, eventId: id() }), { status: 409 });
    assert.equal(
        (
            await send({
                ...lease,
                sequence: 2,
                eventId: id(),
                type: "stopped",
                effects: "none",
                body: "未提交任何版本",
            })
        ).state,
        "stopped",
    );
});

test("AC3 节点签发者失去项目资格时，目录与实际授权同时失效", async (t) => {
    const { a, b, grant, root, workspaceId, projectId, executorId, as } =
        await fixture(t);
    await a.write("/workspaces/" + workspaceId + "/owners", {
        operationId: id(),
        toId: executorId,
    });
    const issued = nodeRegistration.parse(
        await b.write(root + "/nodes", { ...grant, operationId: id() }),
    );
    const disabled = async () =>
        executionDirectory
            .parse(await a.read(root))
            .nodes.find((n) => n.id === issued.id)?.disabled;
    assert.equal(await disabled(), false);
    await a.write("/projects/" + projectId + "/access", {
        userId: executorId,
        grant: false,
    });
    assert.equal(await disabled(), true);
    await assert.rejects(as(issued, listActions), { status: 404 });
    const revoked = async () =>
        executionDirectory
            .parse(await a.read(root))
            .nodes.find((n) => n.id === issued.id)?.revoked;
    assert.equal(await revoked(), false);
    await a.write(root + "/nodes/" + issued.id + "/disable", {
        operationId: id(),
    });
    await a.write("/projects/" + projectId + "/access", {
        userId: executorId,
        grant: true,
    });
    assert.equal(await revoked(), true);
    await assert.rejects(as(issued, listActions), { status: 401 });
});

test("S09 事项负责人失权，原代次不得在权限恢复后继续", async (t) => {
    const { a, node, as, send, available, projectId, executorId, overview } =
        await fixture(t, true);
    const request = await available();
    const { lease } = await as(node, (client, p) =>
        claimAction(client, p, request),
    );
    const grant = (grant: boolean) =>
        a.write("/projects/" + projectId + "/access", {
            userId: executorId,
            grant,
        });
    await grant(false);
    const heartbeat = {
        ...lease,
        type: "heartbeat" as const,
        sequence: 1,
        eventId: id(),
    };
    await assert.rejects(send(heartbeat), { status: 409 });
    await grant(true);
    await assert.rejects(send(heartbeat), { status: 409 });
    const run = (await overview()).actions[0].runs[0];
    assert.equal(run.state, "stopping");
    assert.equal(run.authGeneration, lease.authGeneration + 1);
    assert.equal(
        (
            await send({
                ...lease,
                type: "stopped",
                sequence: 1,
                body: "已停止，无外部写入",
                effects: "none",
                eventId: id(),
            })
        ).state,
        "stopped",
    );
});
test("S09 撤权和再授权均在两次轮询之间，依然阻止领取和续租", async (t) => {
    const { a, node, as, available, projectId, executorId, overview, db } =
        await fixture(t, true);
    const request = await available();
    for (const grant of [false, true])
        await a.write("/projects/" + projectId + "/access", {
            userId: executorId,
            grant,
        });
    await assert.rejects(
        as(node, (client, p) => claimAction(client, p, request)),
        { status: 409 },
    );
    assert.deepEqual(await as(node, listActions), []);
    await executionTransaction(db.pool, expireRuns);
    assert.equal((await overview()).actions[0].runs[0].state, "stopped");
});
test("S09 撤权后恢复也不能给已失效的等待尝试写入新答复", async (t) => {
    const {
        a,
        node,
        as,
        send,
        available,
        projectId,
        executorId,
        runPath,
        overview,
    } = await fixture(t);
    const request = await available();
    const { lease } = await as(node, (client, p) =>
        claimAction(client, p, request),
    );
    const question = await send({
        ...lease,
        type: "ask",
        body: "新草稿是否保留？",
        eventId: id(),
        sequence: 1,
    });
    for (const grant of [false, true])
        await a.write("/projects/" + projectId + "/access", {
            userId: executorId,
            grant,
        });
    await rejected(
        await a.post(runPath(lease.runId) + "/commands", {
            revision: question.revision,
            type: "answer",
            reason: "应保留",
            operationId: id(),
        }),
        409,
        "EXECUTION_STALE",
    );
    const run = (await overview()).actions[0].runs[0];
    assert.equal(run.answered, false);
    assert.ok(!run.events.some((e) => e.kind === "answer"));
});

test("S09 轮询在事项锁上排队时，停用同一节点不能死锁或返回过期行动", async (t) => {
    const { actorId, workspaceId, item, node, db, as, overview } =
        await fixture(t);
    const writer = await db.pool.connect();
    try {
        await writer.query("begin");
        await writer.query("select from items where id=$1 for update", [
            item.id,
        ]);
        let started!: (pid: number) => void;
        const waiting = new Promise<number>((resolve) => {
            started = resolve;
        });
        const listing = as(node, async (client, p) => {
            const { rows } = await client.query<{ pid: number }>(
                "select pg_backend_pid() as pid",
            );
            started(rows[0].pid);
            return pollNode(client, p, {
                active: [],
                capabilities: [{ key: "docs.save", version: 1 }],
            });
        }).then(
            (result) => ({ result, error: null }),
            (error) => ({ result: null, error }),
        );
        const pid = await waiting;
        // Synchronize on the real waiter; a delay would make the order nondeterministic.
        const deadline = performance.now() + 3000;
        while (
            !(
                await writer.query(
                    "select 1 where pg_backend_pid()=any(pg_blocking_pids($1))",
                    [pid],
                )
            ).rowCount
        ) {
            assert.ok(
                performance.now() < deadline,
                "poll did not wait for the item",
            );
        }
        await disable(writer, actorId, workspaceId, "nodes", node.id, id());
        await writer.query("commit");
        const { error } = await listing;
        assert.equal(error?.status, 404);
        assert.equal((await overview()).actions[0].runs[0].state, "stopped");
    } finally {
        await writer.query("rollback");
        writer.release();
    }
});

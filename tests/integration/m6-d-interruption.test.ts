import assert from "node:assert/strict";
import { test } from "node:test";
import { inboxSnapshot } from "../../shared/inbox.ts";
import { channelResult, signalSnapshot } from "../../shared/signals.ts";
import { transaction } from "../../src/write.ts";
import { claimAction, expireRuns } from "../../src/execution/service.ts";
import { executionFixture } from "../support/execution.ts";
import { database } from "../support/database.ts";
import { firstDraft, selection } from "../support/delivery.ts";
import { threePeople, rejected } from "../support/identity.ts";

test("S09 执行中断只按当前状态聚合，重试后清除，执行凭据和消息凭据不互换", async (t) => {
    const { a, c, api, as, node, available, send, runPath, flow, workspaceId } =
        await executionFixture(t);
    const path = "/workspaces/" + workspaceId + "/signals?risk=interrupted";
    await rejected(
        await fetch(api.origin + "/api/messages/v1/feed", {
            headers: { Authorization: "Bearer " + node.token },
        }),
        401,
        "MESSAGE_REQUIRED",
    );
    const first = await available();
    const { lease } = await as(node, (client, p) =>
        claimAction(client, p, first),
    );
    const failure = await send({
        ...lease,
        eventId: crypto.randomUUID(),
        sequence: 1,
        type: "fail",
        effects: "none",
        body: "工具退出，未产生影响",
    });
    const queue = signalSnapshot.parse(await a.read(path));
    assert.deepEqual(
        queue.entries.map((row) => row.hash),
        ["execution-" + flow.id],
    );
    const hidden = signalSnapshot.parse(await c.read(path));
    assert.deepEqual(hidden.counts, []);
    assert.deepEqual(hidden.entries, []);
    await a.write(runPath(first.runId) + "/commands", {
        type: "retry",
        revision: failure.revision,
        operationId: crypto.randomUUID(),
        reason: "重新运行离线检查",
    });
    assert.deepEqual(signalSnapshot.parse(await a.read(path)).entries, []);
});

for (const cause of ["disable", "deadline", "standalone"] as const) {
    test("S09 排队停止只在仍阻塞后继时计入中断风险：" + cause, async (t) => {
        const {
            a,
            action,
            plan,
            path,
            node,
            second,
            db,
            workspaceId,
            item,
            flow,
            overview,
            root,
        } = await executionFixture(t);
        const dependent =
            cause === "standalone"
                ? null
                : await a.write(path + "/actions", {
                      ...plan,
                      nodeId: second.id,
                      title: "等待上游核对",
                      operationId: crypto.randomUUID(),
                      dependsOn: [action.id],
                  });
        const queue = async () =>
            signalSnapshot.parse(
                await a.read(
                    "/workspaces/" + workspaceId + "/signals?risk=interrupted",
                ),
            );
        assert.deepEqual((await queue()).entries, []);
        if (cause === "deadline") {
            await db.pool.query(
                "update execution_runs set deadline=clock_timestamp()-interval '1 second' where action_id=$1 and state='queued'",
                [action.id],
            );
            await transaction(db.pool, expireRuns);
        } else {
            await a.write(root + "/nodes/" + node.id + "/disable", {
                operationId: crypto.randomUUID(),
            });
        }
        const { actions } = await overview();
        assert.equal(actions.find((x) => x.id === action.id)?.state, "stopped");
        if (dependent)
            assert.equal(
                actions.find((x) => x.id === dependent.id)?.state,
                "waiting",
            );
        const stopped = await queue();
        assert.deepEqual(
            stopped.entries.map((row) => row.id),
            dependent ? [flow.id] : [],
        );
        assert.equal(
            stopped.projects.find((p) => p.projectId === item.projectId)?.count,
            dependent ? 1 : 0,
        );
        if (dependent) {
            await a.write(flow.path + "/planning", {
                revision: item.revision,
                operationId: crypto.randomUUID(),
                change: { priority: 2 },
            });
            assert.deepEqual((await queue()).entries, []);
        }
    });
}

test("S09 当前依赖行动仍被阻塞时，重试耗尽不能移除中断风险", async (t) => {
    const {
        a,
        as,
        node,
        available,
        send,
        runPath,
        path,
        flow,
        workspaceId,
        plan,
        action,
        overview,
        item,
    } = await executionFixture(t);
    const dependent = await a.write(path + "/actions", {
        ...plan,
        title: "等待核对",
        operationId: crypto.randomUUID(),
        dependsOn: [action.id],
    });
    const risks = async () =>
        signalSnapshot
            .parse(
                await a.read(
                    "/workspaces/" + workspaceId + "/signals?risk=interrupted",
                ),
            )
            .entries.map((row) => row.id);
    async function fail() {
        const next = await available();
        const { lease } = await as(node, (client, p) =>
            claimAction(client, p, next),
        );
        const failure = await send({
            ...lease,
            eventId: crypto.randomUUID(),
            sequence: 1,
            type: "fail",
            effects: "none",
            body: "检查失败",
        });
        return a.post(runPath(next.runId) + "/commands", {
            type: "retry",
            revision: failure.revision,
            operationId: crypto.randomUUID(),
            reason: "重新核对",
        });
    }
    await a.json(await fail());
    await rejected(await fail(), 422, "INVALID_TRANSITION");
    assert.equal(
        (await overview()).actions.find((x) => x.id === dependent.id)?.state,
        "waiting",
    );
    assert.deepEqual(await risks(), [flow.id]);
    await a.write(flow.path + "/planning", {
        revision: item.revision,
        operationId: crypto.randomUUID(),
        change: { priority: 2 },
    });
    assert.deepEqual(await risks(), []);
});

for (const effects of ["none", "unknown"] as const) {
    test("S09 修订变化后仅保留待核销副作用：" + effects, async (t) => {
        const { a, as, node, available, send, flow, workspaceId, item } =
            await executionFixture(t);
        const path = "/workspaces/" + workspaceId + "/signals?risk=interrupted";
        const first = await available();
        const { lease } = await as(node, (client, p) =>
            claimAction(client, p, first),
        );
        await send({
            ...lease,
            eventId: crypto.randomUUID(),
            sequence: 1,
            type: "fail",
            effects,
            body: "检查未通过",
        });
        const ids = async () =>
            signalSnapshot.parse(await a.read(path)).entries.map((e) => e.id);
        assert.deepEqual(await ids(), [flow.id]);
        await a.write(flow.path + "/planning", {
            revision: item.revision,
            operationId: crypto.randomUUID(),
            change: { priority: 2 },
        });
        assert.deepEqual(await ids(), effects === "none" ? [] : [flow.id]);
    });
}

for (const phase of [
    "verification",
    "acceptance",
    "recheck",
    "replacement",
] as const) {
    test("S05/S13 送验资格失效须重拟或重验：" + phase, async (t) => {
        const db = await database(t);
        const team = await threePeople(t, db);
        const { a, b, c, workspaceId, projectId, outsiderId, actorId } = team;
        const path = "/workspaces/" + workspaceId + "/signals";
        const access = (grant: boolean) =>
            a.write("/projects/" + projectId + "/access", {
                userId: outsiderId,
                grant,
            });
        await access(true);
        const flow = await selection(team, "资格变化");
        await flow.agree();
        const draft = await flow.send(a, {
            ...flow.proposal(),
            verifierId: outsiderId,
            independent: true,
            signerIds: [outsiderId],
            endpoint: "publish",
            publishTarget: "内部验收库",
            conditions: [
                {
                    body: "核对说明",
                    required: true,
                    category: "quality",
                    riskOwnerId: actorId,
                },
            ],
        });
        const agreementId = draft.agreements.at(-1)!.id;
        await flow.send(a, { type: "requestConfirmation", agreementId });
        await flow.send(a, { type: "activate", agreementId });
        await flow.send(b, flow.candidate(firstDraft));
        const stages = async (actor: typeof a) =>
            signalSnapshot
                .parse(await actor.read(path))
                .entries.filter((e) => e.id === flow.id)
                .map((e) => e.risk);
        assert.deepEqual(await stages(c), ["verification"]);
        if (phase === "replacement") {
            const duties = async (actor: typeof a) =>
                inboxSnapshot
                    .parse(
                        await actor.read(
                            "/workspaces/" + workspaceId + "/inbox?view=review",
                        ),
                    )
                    .entries.filter((row) => row.id === flow.id)
                    .map((row) => row.label);
            await flow.send(c, flow.verify(0, "fail"));
            assert.deepEqual(await duties(c), ["待验证"]);
            assert.deepEqual(await duties(a), ["待评估例外"]);
            const next = await flow.send(a, {
                ...flow.proposal(),
                scope: "改为只核对保存失败后的提示",
            });
            assert.deepEqual(await stages(c), []);
            assert.deepEqual(await duties(c), []);
            assert.deepEqual(await duties(a), []);
            await flow.send(a, {
                type: "requestConfirmation",
                agreementId: next.agreements.at(-1)!.id,
            });
            assert.deepEqual(await stages(c), []);
            assert.deepEqual(await duties(c), []);
            assert.deepEqual(await duties(a), ["待确认约定"]);
            return;
        }
        if (phase !== "verification") {
            const item = await flow.send(
                c,
                flow.verify(0, phase === "recheck" ? "fail" : "pass"),
            );
            if (phase === "recheck") {
                const e = item.evidence.at(-1)!;
                await flow.send(a, {
                    type: "approveException",
                    candidateId: e.candidateId,
                    conditionId: e.conditionId,
                    conditionRevision: e.conditionRevision,
                    evidenceId: e.id,
                    reason: "不影响依据",
                    followUp: "下次补齐",
                    expiresAt: new Date(Date.now() + 3600000).toISOString(),
                });
            }
            await flow.send(b, flow.review());
            assert.deepEqual(await stages(c), ["acceptance"]);
        }
        if (phase === "recheck") {
            await db.pool.query(
                "update quality_exceptions set generation=generation+1 where agreement_id=$1",
                [agreementId],
            );
            assert.deepEqual(await stages(c), ["recheck"]);
        } else {
            await access(false);
            await access(true);
            assert.deepEqual(await stages(c), []);
            assert.deepEqual(await stages(a), ["redraft"]);
        }
    });
}

test("S05 私有交接风险仅显示给当前可看交接包的成员；并发开通只产生一份外部授权", async (t) => {
    const db = await database(t);
    const people = await threePeople(t, db);
    const { a, b, c, projectId, workspaceId, outsiderId, actorId } = people;
    const path = "/workspaces/" + workspaceId + "/signals";
    const flow = await selection(people, "待接手规范");
    const item = await flow.agree();
    await a.write("/projects/" + projectId + "/access", {
        userId: outsiderId,
        grant: true,
    });
    await b.write(flow.path + "/handoffs", {
        operationId: crypto.randomUUID(),
        revision: item.revision,
        toId: actorId,
        progress: "已回答",
        blockers: "需复核",
        next: "重新确认约定",
    });
    assert.deepEqual(
        signalSnapshot
            .parse(await a.read(path + "?risk=handoff"))
            .entries.map((r) => r.id),
        [flow.id],
    );
    const outsider = signalSnapshot.parse(await c.read(path + "?risk=handoff"));
    assert.deepEqual(outsider.entries, []);
    assert.equal(
        outsider.projects.find((p) => p.projectId === projectId)?.count,
        0,
    );
    const view = signalSnapshot.parse(await a.read(path));
    const issue = {
        grantTag: view.projects.find((p) => p.projectId === projectId)!
            .grantTag,
        channelId: null,
        operationId: crypto.randomUUID(),
        revision: 0,
        topic: "related",
        projectId,
        action: "issue",
        hours: 1,
    };
    const results = await Promise.all([
        a.write(path, issue),
        a.write(path, issue),
    ]);
    const [left, right] = results.map((result) => channelResult.parse(result));
    assert.deepEqual(left.receipt, right.receipt);
    assert.notEqual(left.token === null, right.token === null);
    await rejected(
        await a.post(path, { ...issue, operationId: crypto.randomUUID() }),
        409,
        "CHANNEL_CHANGED",
    );
});

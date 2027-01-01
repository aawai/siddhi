import assert from "node:assert/strict";
import { join } from "node:path";
import {
    freezeAccess,
    issueRecoveryToken,
    resumeAccess,
    reviewAccess,
} from "../../src/database/recovery-access.ts";
import { readPrivate } from "../../src/database/storage.ts";
import { test, type TestContext } from "node:test";
import type { ItemDetail } from "../../shared/items.ts";
import { inboxSnapshot } from "../../shared/inbox.ts";
import { database } from "../support/database.ts";
import { account, rejected, threePeople } from "../support/identity.ts";
import {
    baseline,
    firstDraft,
    reason,
    secondDraft,
    selection,
} from "../support/delivery.ts";

const future = () => new Date(Date.now() + 3600000).toISOString();
const target = "内部验收库 / 稳定版";
async function setup(t: TestContext, workspace = false) {
    const db = await database(t);
    const people = await threePeople(t, db);
    const { a, b, c, actorId, executorId, outsiderId, projectId } = people;
    const access = (grant: boolean) =>
        a.write(`/projects/${projectId}/access`, { userId: outsiderId, grant });
    await access(true);
    const flow = await selection(
        workspace
            ? { ...people, scope: { ...people.scope, projectId: null } }
            : people,
        "S12 · 人工正式发布",
    );
    await flow.agree();
    const proposal = {
        ...flow.proposal(),
        verifierId: outsiderId,
        independent: true,
        signerIds: [outsiderId],
        endpoint: "publish" as const,
        publishTarget: target,
        conditions: [
            {
                body: "补充示例",
                required: true,
                category: "quality" as const,
                riskOwnerId: actorId,
            },
        ],
    };
    await rejected(
        await flow.post(a, { ...proposal, verifierId: executorId }),
        422,
        "INVALID_TRANSITION",
    );
    const draft = await flow.send(a, proposal);
    const agreementId = draft.agreements.at(-1)!.id;
    await flow.send(a, { type: "requestConfirmation", agreementId });
    await flow.send(a, { type: "activate", agreementId });
    async function review() {
        await flow.send(c, flow.verify(0));
        return flow.send(b, flow.review());
    }
    async function sign(item: ItemDetail) {
        const accept = { type: "accept" as const, baseline: baseline(item) };
        await flow.send(c, accept);
        return flow.send(a, accept);
    }
    return { ...people, db, flow, agreementId, proposal, access, sign, review };
}
function release(item: ItemDetail) {
    const base = {
        candidateId: item.candidateId!,
        digest: item.candidates.at(-1)!.digest,
        target,
    };
    const approve = {
        type: "approvePublish" as const,
        ...base,
        roundId: item.roundId!,
        expiresAt: future(),
    };
    function receipt(
        current: ItemDetail,
        outcome: "success" | "failed" | "unknown",
    ) {
        const approvalId = current.publications.at(-1)!.id;
        return {
            type: "recordPublish" as const,
            ...base,
            approvalId,
            outcome,
            identifier: `release:${approvalId}`,
            evidence: "按原流水号在内部登记簿核对",
        };
    }
    return { approve, receipt };
}
function exception(item: ItemDetail) {
    const failed = item.evidence.at(-1)!;
    return {
        type: "approveException" as const,
        candidateId: failed.candidateId,
        conditionId: failed.conditionId,
        conditionRevision: failed.conditionRevision,
        evidenceId: failed.id,
        reason: "示例不影响规范本身",
        followUp: "下次修订补齐",
        expiresAt: future(),
    };
}

test("S12 · 条件沿用编号时，自动核对路径、匹配词和豁免策略分别改变修订", async (t) => {
    const { a, b, c, flow, proposal } = await setup(t);
    let item = await flow.read();
    const condition = item.agreements.at(-1)!.conditions[0];
    let revision = condition.revision;
    const match = {
        path: "src/version.ts",
        includes: ["稳定版"],
        excludes: [],
    };
    for (const rule of [
        match,
        { ...match, path: "src/other.ts" },
        { ...match, path: "src/other.ts", excludes: ["预览"] },
    ]) {
        const draft = await flow.send(a, {
            ...proposal,
            conditions: [
                {
                    id: condition.id,
                    body: condition.body,
                    required: true,
                    category: "quality",
                    match: rule,
                },
            ],
        });
        const next = draft.agreements.at(-1)!;
        assert.equal(next.conditions[0].revision, ++revision);
        assert.deepEqual(next.conditions[0].match, rule);
        assert.equal(next.conditions[0].riskOwnerId, undefined);
        await flow.send(a, {
            type: "requestConfirmation",
            agreementId: next.id,
        });
        item = await flow.send(a, { type: "activate", agreementId: next.id });
    }
    assert.equal(item.agreements[1].conditions[0].riskOwnerId, item.ownerId);
    await flow.send(b, flow.candidate(firstDraft));
    const failed = await flow.send(c, flow.verify(0, "fail"));
    await rejected(
        await flow.post(a, exception(failed)),
        422,
        "INVALID_TRANSITION",
    );
});

test("S12 · 独立验证、失败例外绑定、到期拒绝末签；退回后必须修改", async (t) => {
    const { a, b, c, db, flow } = await setup(t);
    await flow.send(b, flow.candidate(firstDraft));
    for (const actor of [a, b])
        await rejected(
            await flow.post(actor, flow.verify(0)),
            403,
            "FORBIDDEN",
        );
    const failed = await flow.send(c, flow.verify(0, "fail"));
    const waiver = exception(failed);
    await rejected(
        await flow.post(b, flow.review()),
        422,
        "INVALID_TRANSITION",
    );
    await rejected(await flow.post(c, waiver), 403, "FORBIDDEN");
    await rejected(
        await flow.post(a, { ...waiver, expiresAt: new Date(0).toISOString() }),
        422,
        "INVALID_TRANSITION",
    );
    await flow.send(a, waiver);
    const superseded = await flow.send(c, flow.verify(0, "fail"));
    await rejected(await flow.post(a, waiver), 422, "INVALID_TRANSITION");
    await rejected(
        await flow.post(b, flow.review()),
        422,
        "INVALID_TRANSITION",
    );
    const current = await flow.send(a, exception(superseded));
    const round = await flow.send(b, flow.review());
    assert.equal(round.evidence.at(-1)!.verdict, "fail");
    const frozen = baseline(round);
    assert.equal(frozen.evidence[0].exceptionId, current.exceptions[1].id);
    await rejected(
        await flow.post(c, {
            type: "accept",
            baseline: {
                ...frozen,
                evidence: [
                    {
                        ...frozen.evidence[0],
                        exceptionId: current.exceptions[0].id,
                    },
                ],
            },
        }),
        409,
        "SIGNATURE_STALE",
    );
    await flow.send(c, { type: "accept", baseline: frozen });
    await db.pool.query(
        "update quality_exceptions set expires_at=clock_timestamp() where id=$1",
        [current.exceptions[1].id],
    );
    await rejected(
        await flow.post(a, { type: "accept", baseline: frozen }),
        409,
        "SIGNATURE_STALE",
    );
    const returned = await flow.send(a, {
        type: "return",
        baseline: frozen,
        reason,
    });
    assert.equal(returned.acceptedId, null);
    assert.equal(returned.rounds[0].signatures[1].reason, reason);
    await rejected(
        await flow.post(b, flow.candidate(firstDraft)),
        422,
        "INVALID_TRANSITION",
    );
    await flow.send(b, flow.candidate(secondDraft));
    await rejected(
        await flow.post(a, exception(superseded)),
        422,
        "INVALID_TRANSITION",
    );
});

test("S12 · 原单核对、失败不移动交付；V1 实际发布、V3 认可、V4 待验收，放弃并恢复为 V5", async (t) => {
    const { a, b, c, flow, agreementId, review, sign } = await setup(t);
    await flow.send(b, flow.candidate(firstDraft));
    const first = await sign(await review());
    assert.equal(first.status, "working");
    assert.equal(first.deliveredId, null);
    const { approve, receipt } = release(first);
    await rejected(await flow.post(c, approve), 403, "FORBIDDEN");
    await rejected(
        await flow.post(a, { ...approve, target: "另一个目标" }),
        422,
        "INVALID_TRANSITION",
    );
    const pending = await flow.send(a, approve);
    await rejected(await flow.post(a, approve), 422, "INVALID_TRANSITION");
    const success = receipt(pending, "success");
    await rejected(
        await flow.post(a, { ...success, digest: "0".repeat(64) }),
        422,
        "INVALID_TRANSITION",
    );
    const unknown = await flow.send(a, receipt(pending, "unknown"));
    assert.equal(unknown.publications[0].status, "unknown");
    await rejected(
        await flow.post(b, flow.candidate(secondDraft)),
        422,
        "INVALID_TRANSITION",
    );
    await rejected(await flow.post(a, success), 422, "INVALID_TRANSITION");
    await rejected(
        await flow.post(a, {
            ...success,
            reconcile: true,
            identifier: "无关原单",
        }),
        422,
        "INVALID_TRANSITION",
    );
    const done = await flow.send(a, { ...success, reconcile: true });

    assert.equal(
        done.publications[0].receipts[1].identifier,
        success.identifier,
    );
    assert.equal(done.status, "done");
    assert.equal(done.publishedId, first.acceptedId);
    assert.deepEqual(
        done.publications[0].receipts.map((r) => r.outcome),
        ["unknown", "success"],
    );
    await flow.send(a, { type: "reopen" });
    await flow.send(b, flow.candidate(secondDraft));
    const round = await review();
    await flow.send(a, { type: "accept", baseline: baseline(round) });
    await flow.send(c, {
        type: "return",
        baseline: baseline(round),
        reason: "仅调整末句",
    });
    await flow.send(b, flow.candidate(secondDraft + " 同时清理临时缓存。"));
    const third = await sign(await review());
    const next = release(third);
    const approved = await flow.send(a, next.approve);
    const failure = next.receipt(approved, "failed");
    const failed = await flow.send(a, failure);
    assert.equal(failed.status, "working");
    assert.equal(failed.publications[1].status, "failed");
    await rejected(await flow.post(a, failure), 422, "INVALID_TRANSITION");
    await flow.send(b, flow.candidate(secondDraft + " 仅清理临时缓存。"));
    const fourth = await review();
    assert.equal(fourth.candidates[3].status, "review");
    assert.equal(fourth.acceptedId, third.candidateId);
    assert.equal(fourth.deliveredId, first.candidateId);
    assert.equal(fourth.publishedId, first.candidateId);
    await flow.send(b, { type: "abandon", candidateId: fourth.candidateId! });
    const restored = await flow.send(b, {
        type: "restoreCandidate",
        candidateId: third.candidateId!,
        agreementId,
    });
    assert.equal(restored.candidates[3].status, "abandoned");
    assert.equal(restored.candidates[4].digest, third.candidates[2].digest);
    assert.equal(restored.candidates[4].parentId, fourth.candidateId);
    assert.equal(restored.candidates[4].restoredFrom, third.candidateId);
    assert.equal(restored.acceptedId, third.candidateId);
    assert.equal(restored.roundId, null);
    await rejected(
        await flow.post(b, flow.review()),
        422,
        "INVALID_TRANSITION",
    );
});

test("S12 · 重新加回已撤权的会签人后，仅负责人收到重拟任务，不继续原验收或确认", async (t) => {
    const { a, b, c, flow, access, review, workspaceId, proposal } =
        await setup(t);
    const queue = async (actor: typeof a, view: string) =>
        inboxSnapshot.parse(
            await actor.read(`/workspaces/${workspaceId}/inbox?view=${view}`),
        );
    const duties = async (actor: typeof a, view = "review") =>
        (await queue(actor, view)).entries
            .filter((x) => x.id === flow.id)
            .map((x) => x.label);
    await flow.send(b, flow.candidate(firstDraft));
    assert.deepEqual(await duties(c), ["待验证"]);
    await review();
    assert.deepEqual(await duties(c, "acceptance"), ["待验收"]);
    const before = await queue(a, "review");
    await access(false);
    await access(true);
    assert.notEqual((await queue(a, "review")).stamp, before.stamp);
    assert.deepEqual(await duties(c, "acceptance"), []);
    assert.deepEqual(await duties(a), ["待重拟约定"]);
    const draft = await flow.send(a, proposal);
    const agreementId = draft.agreements.at(-1)!.id;
    await flow.send(a, { type: "requestConfirmation", agreementId });
    assert.deepEqual(await duties(a), ["待确认约定"]);
    await access(false);
    await access(true);
    assert.deepEqual(await duties(a), ["待重拟约定"]);
    assert.equal((await flow.read()).agreements.at(-1)!.revoked, true);
});

test("S12 · 恢复前的例外即使仍在期限内也只能退回重验", async (t) => {
    const { a, b, c, db, flow, workspaceId } = await setup(t);
    await flow.send(b, flow.candidate(firstDraft));
    const failed = await flow.send(c, flow.verify(0, "fail"));
    const waived = await flow.send(a, exception(failed));
    assert.equal(waived.exceptions[0].currentGeneration, true);
    const round = await flow.send(b, flow.review());
    await db.pool.query(
        "update quality_exceptions set generation=generation+1 where id=$1",
        [waived.exceptions[0].id],
    );
    assert.equal((await flow.read()).exceptions[0].currentGeneration, false);
    assert.equal(
        inboxSnapshot
            .parse(
                await a.read(
                    `/workspaces/${workspaceId}/inbox?view=acceptance`,
                ),
            )
            .entries.find((e) => e.id === flow.id)?.label,
        "待退回重新验证",
    );
    await rejected(
        await flow.post(a, { type: "accept", baseline: baseline(round) }),
        409,
        "SIGNATURE_STALE",
    );
    assert.equal(
        (
            await flow.send(a, {
                type: "return",
                baseline: baseline(round),
                reason,
            })
        ).rounds[0].status,
        "returned",
    );
});

test("S12 · 恢复时删除一名验证人的项目授权也永久撤销原约定", async (t) => {
    const { db, agreementId, projectId, outsiderId } = await setup(t);
    const restored = { ...db, generation: db.generation + 1 };
    await freezeAccess(
        db,
        { id: crypto.randomUUID(), createdAt: new Date().toISOString() },
        restored.generation,
    );
    await db.pool.query("update recoveries set switch_at=clock_timestamp()");
    await issueRecoveryToken(restored);
    const { generation, backupId, users, memberships, projects } =
        await reviewAccess(restored);
    await resumeAccess(
        restored,
        await readPrivate(join(db.root, "recovery-token")),
        {
            generation,
            backupId,
            userIds: users.filter((u) => !u.disabled).map((u) => u.userId),
            memberships: memberships
                .filter((m) => m.active)
                .map(({ workspaceId, userId, role }) => ({
                    workspaceId,
                    userId,
                    role,
                })),
            projects: projects
                .filter(
                    (p) => p.projectId !== projectId || p.userId !== outsiderId,
                )
                .map(({ projectId, userId }) => ({ projectId, userId })),
        },
    );
    assert.equal(
        (
            await db.pool.query(
                "select from delivery_revocations where agreement_id=$1",
                [agreementId],
            )
        ).rowCount,
        1,
    );
});

test("S12 · 授权后失权再加入不能恢复旧签署，退出后须改派", async (t) => {
    const {
        a,
        b,
        c,
        flow,
        access,
        review,
        sign,
        workspaceId,
        proposal,
        executorId,
    } = await setup(t);
    await flow.send(b, flow.candidate(firstDraft));
    const { approve, receipt } = release(await sign(await review()));
    const pending = await flow.send(a, approve);
    await access(false);
    await access(true);
    assert.equal((await flow.read()).agreements.at(-1)!.revoked, true);
    const success = receipt(pending, "success");
    await rejected(await flow.post(a, success), 422, "INVALID_TRANSITION");
    const closed = await flow.send(a, { ...success, reconcile: true });
    assert.equal(closed.publications[0].status, "revoked");
    assert.equal(closed.publishedId, null);
    await rejected(await flow.post(a, approve), 409, "SIGNATURE_STALE");
    await c.write(`/workspaces/${workspaceId}/leave`, {
        operationId: crypto.randomUUID(),
    });
    await rejected(await flow.post(a, proposal), 404, "NOT_FOUND");
    await rejected(
        await flow.post(a, {
            ...proposal,
            verifierId: executorId,
            signerIds: [],
        }),
        422,
        "INVALID_TRANSITION",
    );
    const replacement = await flow.send(a, {
        ...proposal,
        verifierId: closed.ownerId,
        signerIds: [],
    });
    const agreementId = replacement.agreements.at(-1)!.id;
    await flow.send(a, { type: "requestConfirmation", agreementId });
    await flow.send(a, { type: "activate", agreementId });
    await flow.send(b, flow.candidate(secondDraft));
    await flow.send(a, flow.verify(0));
    assert.equal((await flow.send(b, flow.review())).status, "review");
});

test("S12 · 团队另一位所有者可以核对原单，不能抢先登记仍有效的授权", async (t) => {
    const { a, b, workspaceId, executorId, flow, review, sign } = await setup(
        t,
        true,
    );
    await a.write(`/workspaces/${workspaceId}/owners`, {
        operationId: crypto.randomUUID(),
        toId: executorId,
    });
    await flow.send(b, flow.candidate(firstDraft));
    const { approve, receipt } = release(await sign(await review()));
    const pending = await flow.send(a, approve);
    const success = receipt(pending, "success");
    await rejected(await flow.post(b, success), 403, "FORBIDDEN");
    await rejected(
        await flow.post(b, { ...success, reconcile: true }),
        422,
        "INVALID_TRANSITION",
    );
    await flow.send(a, receipt(pending, "unknown"));
    const done = await flow.send(b, { ...success, reconcile: true });
    assert.equal(done.publications[0].status, "success");
    assert.equal(done.publications[0].receipts[1].authorId, executorId);
    assert.equal(done.publishedId, approve.candidateId);
    assert.equal(done.status, "done");
});

test("S12 · 仅负责授权的团队所有者退出后，原单必须核对且不推进交付", async (t) => {
    const { a, b, api, workspaceId, flow, review, sign } = await setup(t, true);
    const publisher = api.client();
    const { token } = await a.invite(workspaceId);
    await publisher.write("/redeem", { ...account("发布人"), token });
    const workspace = "/workspaces/" + workspaceId;
    await a.write(workspace + "/owners", {
        operationId: crypto.randomUUID(),
        toId: (await publisher.who()).user!.id,
    });
    await flow.send(b, flow.candidate(firstDraft));
    const { approve, receipt } = release(await sign(await review()));
    const pending = await flow.send(publisher, approve);
    await publisher.write(workspace + "/leave", {
        operationId: crypto.randomUUID(),
    });
    assert.equal((await flow.read()).publications[0].status, "unknown");
    const closed = await flow.send(a, {
        ...receipt(pending, "success"),
        reconcile: true,
    });
    assert.equal(closed.publications[0].status, "revoked");
    assert.equal(closed.publishedId, null);
    await rejected(await flow.post(a, approve), 422, "INVALID_TRANSITION");
});

test("S12 · 项目移交再转回不复活未知原单；已成功的历史回执只提示重新评估", async (t) => {
    const {
        a,
        b,
        workspaceId,
        projectId,
        actorId,
        executorId,
        flow,
        review,
        sign,
    } = await setup(t);
    const workspace = `/workspaces/${workspaceId}`;
    await a.write(workspace + "/owners", {
        operationId: crypto.randomUUID(),
        toId: executorId,
    });
    await flow.send(b, flow.candidate(firstDraft));
    const { approve, receipt } = release(await sign(await review()));
    const pending = await flow.send(a, approve);
    await flow.send(a, receipt(pending, "unknown"));
    const stamp = async (actor: typeof a) =>
        inboxSnapshot.parse(await actor.read(workspace + "/inbox?view=review"))
            .stamp;
    const beforeA = await stamp(a),
        beforeB = await stamp(b);
    await a.write(workspace + "/transfer-project", {
        operationId: crypto.randomUUID(),
        projectId,
        toId: executorId,
    });
    assert.notEqual(await stamp(a), beforeA);
    assert.notEqual(await stamp(b), beforeB);
    await b.write(workspace + "/transfer-project", {
        operationId: crypto.randomUUID(),
        projectId,
        toId: actorId,
    });
    const duties = async () =>
        inboxSnapshot
            .parse(await a.read(workspace + "/inbox?view=review"))
            .entries.filter(
                (entry) => entry.hash === "candidate-" + approve.candidateId,
            )
            .map((entry) => entry.label);
    assert.deepEqual(await duties(), ["待核对发布回执"]);
    const closed = await flow.send(a, {
        ...receipt(pending, "success"),
        reconcile: true,
    });
    assert.equal(closed.publications[0].status, "revoked");
    assert.equal(closed.publishedId, null);
    assert.equal(closed.deliveredId, null);
    await rejected(await flow.post(a, approve), 422, "INVALID_TRANSITION");
    assert.deepEqual(await duties(), ["待重新评估发布"]);
});

test("S12 · 授权仍在有效期内但例外到期，直接核对成功而不虚报未知", async (t) => {
    const { a, b, c, db, flow, sign } = await setup(t);
    await flow.send(b, flow.candidate(firstDraft));
    const result = await flow.send(c, flow.verify(0, "fail"));
    await flow.send(a, exception(result));
    const signed = await sign(await flow.send(b, flow.review()));
    const { approve, receipt } = release(signed);
    const pending = await flow.send(a, approve);
    const success = receipt(pending, "success");
    await db.pool.query(
        "update quality_exceptions set expires_at=clock_timestamp() where id=$1",
        [signed.exceptions[0].id],
    );
    await rejected(await flow.post(a, success), 409, "SIGNATURE_STALE");
    const closed = await flow.send(a, { ...success, reconcile: true });
    assert.equal(closed.publications[0].status, "revoked");
    assert.deepEqual(
        closed.publications[0].receipts.map((r) => r.outcome),
        ["success"],
    );
    assert.equal(closed.publishedId, null);
    assert.equal(closed.status, "working");
});

test("S12 · 恢复代次切换阻止发布成功，旧操作只对账不重发", async (t) => {
    const { a, b, db, flow, sign, review } = await setup(t);
    await flow.send(b, flow.candidate(firstDraft));
    const { approve, receipt } = release(await sign(await review()));
    const pending = await flow.send(a, approve);
    const success = receipt(pending, "success");
    await db.pool.query(
        "update publication_approvals set generation=generation+1 where id=$1",
        [success.approvalId],
    );
    assert.equal((await flow.read()).publications[0].status, "unknown");
    await rejected(await flow.post(a, success), 422, "INVALID_TRANSITION");
    const command = flow.command({ ...success, reconcile: true });
    const path = flow.path + "/commands";
    const recorded = await a.write(path, command);
    assert.deepEqual(await a.write(path, command), recorded);
    const current = await flow.read();
    assert.equal(current.publications[0].receipts.length, 1);
    assert.equal(current.publishedId, null);
    assert.equal(current.status, "working");
});

test("S12 · 私有事项未决回执必须先由原项目负责人核对，换人不能使其无法对账", async (t) => {
    const people = await threePeople(t, await database(t));
    const { a, workspaceId, projectId, actorId, executorId } = people;
    const flow = await selection(
        {
            ...people,
            b: a,
            executorId: actorId,
            scope: { ...people.scope, private: true },
        },
        "私有规范发布",
    );
    await flow.agree();
    const draft = await flow.send(a, {
        ...flow.proposal(),
        endpoint: "publish",
        publishTarget: target,
    });
    const agreementId = draft.agreements.at(-1)!.id;
    await flow.send(a, { type: "requestConfirmation", agreementId });
    await flow.send(a, { type: "activate", agreementId });
    await flow.send(a, flow.candidate(firstDraft));
    const item = await flow.send(a, {
        type: "accept",
        baseline: baseline(await flow.checkAndSend()),
    });
    const { approve, receipt } = release(item);
    const pending = await flow.send(a, approve);
    const path = "/workspaces/" + workspaceId;
    await a.write(path + "/owners", {
        operationId: crypto.randomUUID(),
        toId: executorId,
    });
    const transfer = () => ({
        operationId: crypto.randomUUID(),
        projectId,
        toId: executorId,
    });
    await rejected(
        await a.post(path + "/transfer-project", transfer()),
        422,
        "INVALID_TRANSITION",
    );
    await flow.send(a, receipt(pending, "unknown"));
    await rejected(
        await a.post(path + "/transfer-project", transfer()),
        422,
        "INVALID_TRANSITION",
    );
    const done = await flow.send(a, {
        ...receipt(pending, "success"),
        reconcile: true,
    });
    assert.equal(done.deliveredId, item.acceptedId);
    await a.write(path + "/transfer-project", transfer());
});

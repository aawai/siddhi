import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewPage, reviewResults } from "../../shared/reviews.ts";
import { answerDuties, handoffHistory } from "../../shared/handoffs.ts";
import type { ItemDetail, Receipt } from "../../shared/items.ts";
import { database } from "../support/database.ts";
import { account, rejected, threePeople } from "../support/identity.ts";
import {
    baseline,
    firstDraft,
    secondDraft,
    selection,
} from "../support/delivery.ts";

const operation = () => ({ operationId: crypto.randomUUID() });
function packet(revision: number, toId: string) {
    return {
        ...operation(),
        revision,
        toId,
        progress: "已核对保存超时",
        blockers: "还缺断网分支",
        next: "复核并补交",
    };
}

test("S05: the executor hands off a live review; both sessions expire and the successor delivers only against a newly confirmed basis", async (t) => {
    const db = await database(t);
    const people = await threePeople(t, db);
    const {
        a,
        b,
        c,
        api,
        executorId,
        outsiderId,
        workspaceId,
        projectId,
        actorId,
    } = people;
    const mobile = api.client();
    await mobile.write("/login", account("乙"));
    const flow = await selection(people, "超时规则交接");
    await flow.agree();
    await flow.send(b, flow.candidate(firstDraft));
    const before = await flow.checkAndSend();
    const path = flow.path + "/handoffs";
    const data = packet(before.revision, outsiderId);
    const workspace = `/workspaces/${workspaceId}`;
    const grant = `/projects/${projectId}/access`;
    await rejected(await b.post(path, data), 404, "NOT_FOUND");
    await rejected(await c.send(path), 404, "NOT_FOUND");
    await rejected(
        await b.post(workspace + "/leave", operation()),
        422,
        "INVALID_TRANSITION",
    );
    await a.write(grant, { userId: outsiderId, grant: true });
    await rejected(
        await c.post(path, packet(before.revision, actorId)),
        403,
        "FORBIDDEN",
    );
    await rejected(
        await b.post(flow.path + "/transfer-owner", data),
        403,
        "FORBIDDEN",
    );
    await rejected(
        await b.post(path, { ...data, revision: before.revision - 1 }),
        409,
        "ITEM_STALE",
    );
    const result = await b.write<Receipt>(path, data);
    assert.deepEqual(await b.write(path, data), result);
    await rejected(
        await b.post(path, { ...data, progress: "不同内容" }),
        409,
        "IDEMPOTENCY_CONFLICT",
    );
    const history = handoffHistory.parse(await c.read(path));
    assert.deepEqual(history, await b.read(path));
    assert.equal(history.length, 1);
    assert.deepEqual(history[0], {
        ...history[0],
        itemId: before.id,
        itemRevision: before.revision + 1,
        fromId: executorId,
        toId: outsiderId,
        issuerId: executorId,
        progress: data.progress,
        blockers: data.blockers,
        next: data.next,
        agreementId: before.agreementId,
        candidateId: before.candidateId,
        acceptedId: before.acceptedId,
    });
    const audit = await db.pool.query(
        "select a.details from audit a join outbox o on o.audit_id=a.id where a.command='item.handoff' and a.operation_id=$1",
        [data.operationId],
    );
    assert.equal(audit.rowCount, 1);
    assert.equal(audit.rows[0].details.assigneeId, outsiderId);
    assert.ok(!JSON.stringify(audit.rows).includes(data.progress));
    await a.write(grant, { userId: executorId, grant: false });
    await rejected(await b.send(path), 404, "NOT_FOUND");
    await rejected(await b.post(path, data), 404, "NOT_FOUND");
    await a.write(workspace + "/disable", { userId: executorId });
    for (const device of [b, mobile]) {
        await rejected(await device.send(path), 401, "SIGN_IN_REQUIRED");
        await rejected(
            await device.post("/login", account("乙")),
            401,
            "INVALID_CREDENTIALS",
        );
    }
    const after = await flow.read(c);
    assert.equal(after.status, "working");
    assert.equal(after.assigneeId, outsiderId);
    assert.equal(after.ownerId, actorId);
    assert.equal(after.agreementId, null);
    assert.equal(after.rounds.at(-1)?.status, "invalidated");
    assert.equal(after.candidates[0].body, firstDraft);
    assert.deepEqual(
        after.agreements[0].snapshot,
        before.agreements[0].snapshot,
    );
    const command = (body: object) => ({
        ...body,
        ...operation(),
        revision: after.revision,
    });
    await rejected(
        await c.post(
            flow.path + "/commands",
            command(flow.candidate(secondDraft)),
        ),
        422,
        "INVALID_TRANSITION",
    );
    await rejected(
        await a.post(
            flow.path + "/commands",
            command({ type: "accept", baseline: baseline(before) }),
        ),
        422,
        "INVALID_TRANSITION",
    );
    await a.write(
        flow.path + "/commands",
        command({ ...flow.proposal(), assigneeId: outsiderId }),
    );
    let item = await flow.read();
    const agreementId = item.agreements.at(-1)!.id;
    for (const type of ["requestConfirmation", "activate"]) {
        await a.write(flow.path + "/commands", {
            type,
            agreementId,
            revision: item.revision,
            ...operation(),
        });
        item = await flow.read();
    }
    assert.equal(item.assigneeId, outsiderId);
    await c.write(flow.path + "/commands", {
        ...flow.candidate(secondDraft),
        agreementId,
        revision: item.revision,
        ...operation(),
    });
    const resumed = await flow.read(c);
    assert.equal(resumed.candidates.at(-1)!.parentId, before.candidateId);
    assert.equal(resumed.candidates.at(-1)!.authorId, outsiderId);
    assert.equal(resumed.candidates.at(-1)!.body, secondDraft);
    await a.write(grant, { userId: outsiderId, grant: false });
    await rejected(await c.send(path), 404, "NOT_FOUND");
});

test("S05: ownership is explicit, private work stays private and a departing owner loses every session but not their account", async (t) => {
    const db = await database(t);
    const {
        a,
        b,
        c,
        api,
        scope,
        owner,
        actorId,
        executorId,
        outsiderId,
        workspaceId,
        projectId,
    } = await threePeople(t, db);
    const mobile = api.client();
    await mobile.write("/login", account("甲"));
    const workspace = `/workspaces/${workspaceId}`;
    const personal = owner.workspaces.find((w) => w.personal)!;
    await rejected(
        await a.post(`/workspaces/${personal.id}/leave`, operation()),
        403,
        "FORBIDDEN",
    );
    await rejected(
        await a.post(workspace + "/leave", operation()),
        422,
        "INVALID_TRANSITION",
    );
    const shared = await a.write("/items", {
        ...scope,
        title: "共享待办",
        ...operation(),
    });
    const draft = await a.write("/items", {
        ...scope,
        private: true,
        title: "个人备注不移交",
        ...operation(),
    });
    const input = packet(1, executorId);
    await rejected(
        await a.post(`/items/${draft.id}/handoffs`, input),
        404,
        "NOT_FOUND",
    );
    await rejected(
        await b.post(workspace + "/owners", {
            ...operation(),
            toId: outsiderId,
        }),
        403,
        "FORBIDDEN",
    );
    const move = { ...operation(), projectId, toId: executorId };
    await rejected(
        await a.post(workspace + "/transfer-project", move),
        422,
        "INVALID_TRANSITION",
    );
    await a.write(workspace + "/owners", { ...operation(), toId: executorId });
    await rejected(
        await a.post(workspace + "/leave", operation()),
        422,
        "INVALID_TRANSITION",
    );
    const token = await a.invite(workspaceId, projectId);
    await a.write(workspace + "/transfer-project", move);
    await rejected(
        await api
            .client()
            .post("/redeem", { ...account("旧项目邀请"), token: token.token }),
        422,
        "INVALID_INVITATION",
    );
    await rejected(
        await a.post(workspace + "/leave", operation()),
        422,
        "INVALID_TRANSITION",
    );
    const path = `/items/${shared.id}`;
    await a.write(path + "/transfer-owner", input);
    await b.write(`/projects/${projectId}/access`, {
        userId: outsiderId,
        grant: true,
    });
    assert.deepEqual(await c.read(path + "/handoffs"), []);
    const invitation = await a.invite(workspaceId);
    await a.write(workspace + "/leave", operation());
    for (const device of [a, mobile])
        await rejected(await device.send(path), 401, "SIGN_IN_REQUIRED");
    await a.write("/login", account("甲"));
    await rejected(await a.send(path + "/handoffs"), 404, "NOT_FOUND");
    assert.equal((await a.who()).localOwner, true);
    await rejected(
        await api.client().post("/redeem", {
            ...account("过期邀请"),
            token: invitation.token,
        }),
        422,
        "INVALID_INVITATION",
    );
    const successor = await b.who();
    assert.equal(successor.localOwner, false);
    const team = successor.workspaces.find((w) => w.id === workspaceId)!;
    assert.equal(team.role, "owner");
    assert.equal(team.projects[0].ownerId, executorId);
    assert.ok(!team.members.some((m) => m.id === actorId));
    await rejected(await b.send(`/items/${draft.id}`), 404, "NOT_FOUND");
    const item = await b.read<ItemDetail>(path);
    assert.equal(item.ownerId, executorId);
    assert.equal(item.kind, "standard");
    await b.write(path + "/commands", {
        ...operation(),
        revision: item.revision,
        type: "start",
    });
    assert.equal((await b.read<ItemDetail>(path)).status, "working");
});

test("S05: executor handoff does not imply consent to reassign unanswered questions", async (t) => {
    const db = await database(t);
    const people = await threePeople(t, db);
    const { a, b, c, workspaceId, projectId, actorId, executorId, outsiderId } =
        people;
    const flow = await selection(people, "阻塞问题待交接");
    const { path, questionId } = flow;
    const route = path + "/transfer-answer";
    const duties = path + "/answer-duties";
    const access = "/projects/" + projectId + "/access";
    const workspace = "/workspaces/" + workspaceId;
    const initial = await flow.read();
    const request = {
        ...operation(),
        revision: initial.revision,
        questionId,
        toId: outsiderId,
    };
    await rejected(await a.post(route, request), 404, "NOT_FOUND");
    await rejected(await b.post(route, request), 403, "FORBIDDEN");
    await rejected(await c.send(duties), 404, "NOT_FOUND");
    await a.write(access, { userId: outsiderId, grant: true });
    const receipt = await a.write<Receipt>(
        path + "/handoffs",
        packet(initial.revision, outsiderId),
    );
    assert.equal((await flow.read()).questions[0].respondentId, executorId);
    await rejected(await a.post(route, request), 409, "ITEM_STALE");
    request.revision = receipt.revision;
    await rejected(
        await a.post(route, { ...request, toId: executorId }),
        422,
        "INVALID_TRANSITION",
    );
    const other = await selection(people, "不可跨事项改派");
    await rejected(
        await a.post(route, { ...request, questionId: other.questionId }),
        404,
        "NOT_FOUND",
    );
    await other.send(b, {
        type: "answer",
        questionId: other.questionId,
        body: "现有答复",
    });
    await rejected(
        await b.post(workspace + "/leave", operation()),
        422,
        "INVALID_TRANSITION",
    );
    await rejected(
        await a.post(workspace + "/disable", { userId: executorId }),
        422,
        "INVALID_TRANSITION",
    );
    assert.deepEqual(answerDuties.parse(await a.read(duties)).pending, [
        questionId,
    ]);
    const result = await a.write<Receipt>(route, request);
    assert.deepEqual(await a.write(route, request), result);
    await rejected(
        await a.post(route, { ...request, toId: actorId }),
        409,
        "IDEMPOTENCY_CONFLICT",
    );
    const events = answerDuties.parse(await c.read(duties)).history;
    assert.deepEqual(
        events.map(({ questionId, fromId, toId, issuerId, revision }) => ({
            questionId,
            fromId,
            toId,
            issuerId,
            revision,
        })),
        [
            {
                questionId,
                fromId: executorId,
                toId: outsiderId,
                issuerId: actorId,
                revision: result.revision,
            },
        ],
    );
    const answer = {
        ...operation(),
        type: "answer",
        questionId,
        revision: result.revision,
        body: "接手核对",
    };
    await rejected(await b.post(path + "/commands", answer), 403, "FORBIDDEN");
    await a.write(access, { userId: outsiderId, grant: false });
    await rejected(await c.send(duties), 404, "NOT_FOUND");
    await rejected(await c.post(path + "/commands", answer), 404, "NOT_FOUND");
    await a.write(access, { userId: outsiderId, grant: true });
    await c.write(path + "/commands", answer);
    await b.write(workspace + "/leave", operation());
    // A pending owner decision is not an answer duty. Keep the old author's
    // reply, even though they have left before the owner submits a verdict.
    const decided = await other.send(a, other.decision());
    assert.equal(decided.questions[0].answers[0].authorId, executorId);
    assert.equal(
        (await flow.read()).questions[0].answers[0].authorId,
        outsiderId,
    );
});

test("S05: a dispute renews the duty without rewriting earlier replies or decisions", async (t) => {
    const db = await database(t);
    const people = await threePeople(t, db);
    const { a, b, c, executorId, outsiderId, workspaceId, projectId } = people;
    const flow = await selection(people, "答复争议重开");
    const { path, questionId } = flow;
    const before = await flow.agree();
    await a.write("/projects/" + projectId + "/access", {
        userId: outsiderId,
        grant: true,
    });
    const moved = await b.write<Receipt>(
        path + "/handoffs",
        packet(before.revision, outsiderId),
    );
    const transfer = {
        ...operation(),
        revision: moved.revision,
        questionId,
        toId: outsiderId,
    };
    await rejected(
        await a.post(path + "/transfer-answer", transfer),
        422,
        "INVALID_TRANSITION",
    );
    const { basis } = reviewPage.parse(
        await a.read("/workspaces/" + workspaceId + "/reviews?filter=all"),
    ).rows[0];
    const [dispute] = reviewResults.parse(
        await a.write("/reviews/batch", {
            entries: [
                { ...operation(), basis, action: "reopen", body: "需重新核实" },
            ],
        }),
    ).results;
    assert.ok(dispute.ok);
    const leave = "/workspaces/" + workspaceId + "/leave";
    await rejected(await b.post(leave, operation()), 422, "INVALID_TRANSITION");
    const reassigned = await a.write<Receipt>(path + "/transfer-answer", {
        ...transfer,
        revision: dispute.receipt.revision,
    });
    await b.write(leave, operation());
    const current = await flow.read();
    assert.deepEqual(current.questions[0].answers, before.questions[0].answers);
    assert.deepEqual(
        current.questions[0].decisions,
        before.questions[0].decisions,
    );
    await rejected(
        await a.post(path + "/commands", {
            ...operation(),
            ...flow.decision(),
            revision: reassigned.revision,
        }),
        422,
        "INVALID_TRANSITION",
    );
    const replied = await c.write<Receipt>(path + "/commands", {
        ...operation(),
        revision: reassigned.revision,
        type: "answer",
        questionId,
        body: "重新核实后确认",
    });
    await a.write(path + "/commands", {
        ...operation(),
        ...flow.decision(),
        revision: replied.revision,
    });
    assert.deepEqual(
        (await flow.read()).questions[0].answers.map((a) => a.authorId),
        [executorId, outsiderId],
    );
});

test("S05: restore archived shared work before transferring closed ownership; preserve signatures through reopening", async (t) => {
    const db = await database(t);
    const { a, b, c, actorId, executorId, outsiderId, workspaceId, scope } =
        await threePeople(t, db);
    const leave = "/workspaces/" + workspaceId + "/leave";
    const draft = await b.write("/items", {
        ...operation(),
        ...scope,
        private: true,
        title: "私人待答",
        question: { body: "不共享", respondentId: executorId, blocking: true },
    });
    const privateItem = await b.read<ItemDetail>("/items/" + draft.id);
    await rejected(
        await b.post("/items/" + draft.id + "/transfer-answer", {
            ...operation(),
            revision: privateItem.revision,
            questionId: privateItem.questions[0].id,
            toId: actorId,
        }),
        404,
        "NOT_FOUND",
    );
    const create = async (title: string) =>
        "/items/" +
        (await b.write("/items", { ...scope, title, ...operation() })).id;
    const cancelled = await create("取消后找回");
    await b.write(cancelled + "/commands", {
        ...operation(),
        revision: 1,
        type: "cancel",
    });
    await b.write(cancelled + "/planning", {
        ...operation(),
        revision: 2,
        change: { archived: true },
    });
    const blocked = await rejected(
        await b.post(leave, operation()),
        422,
        "INVALID_TRANSITION",
    );
    assert.match(blocked.message, /找回/);
    await rejected(
        await b.post(cancelled + "/transfer-owner", packet(3, actorId)),
        404,
        "NOT_FOUND",
    );
    await b.write(cancelled + "/planning", {
        ...operation(),
        revision: 3,
        change: { archived: false },
    });
    await rejected(await b.post(leave, operation()), 422, "INVALID_TRANSITION");
    const transfer = await b.write<Receipt>(
        cancelled + "/transfer-owner",
        packet(4, actorId),
    );
    assert.equal((await a.read<ItemDetail>(cancelled)).status, "cancelled");
    const path = await create("完成后重开");
    await b.write(path + "/commands", {
        ...operation(),
        revision: 1,
        type: "submit",
        body: "已核实并交付",
    });
    const ready = await b.read<ItemDetail>(path);
    await b.write(path + "/commands", {
        ...operation(),
        revision: ready.revision,
        type: "accept",
        baseline: baseline(ready),
    });
    const done = await b.read<ItemDetail>(path);
    await rejected(await b.post(leave, operation()), 422, "INVALID_TRANSITION");
    await rejected(
        await b.post(path + "/handoffs", packet(done.revision, actorId)),
        422,
        "INVALID_TRANSITION",
    );
    await rejected(
        await b.post(
            path + "/transfer-owner",
            packet(done.revision, outsiderId),
        ),
        404,
        "NOT_FOUND",
    );
    await rejected(
        await a.post(path + "/transfer-owner", packet(done.revision, actorId)),
        403,
        "FORBIDDEN",
    );
    const data = packet(done.revision, actorId);
    const change = await b.write<Receipt>(path + "/transfer-owner", data);
    assert.deepEqual(await b.write(path + "/transfer-owner", data), change);
    await b.write(leave, operation());
    await rejected(
        await a.send("/items/" + draft.id + "/answer-duties"),
        404,
        "NOT_FOUND",
    );
    await rejected(await c.send(path + "/handoffs"), 404, "NOT_FOUND");
    const successor = await a.read<ItemDetail>(path);
    assert.equal(successor.status, "done");
    assert.equal(successor.ownerId, actorId);
    assert.equal(successor.roundId, done.roundId);
    assert.equal(successor.candidateId, done.candidateId);
    const [history] = handoffHistory.parse(await a.read(path + "/handoffs"));
    assert.equal(history.fromId, executorId);
    assert.equal(history.acceptedId, done.acceptedId);
    assert.equal(history.agreementId, done.agreementId);
    await a.write(path + "/commands", {
        ...operation(),
        revision: change.revision,
        type: "reopen",
    });
    const reopened = await a.read<ItemDetail>(path);
    assert.equal(reopened.status, "working");
    assert.equal(reopened.agreementId, null);
    assert.equal(reopened.acceptedId, done.acceptedId);
    assert.equal(reopened.deliveredId, done.deliveredId);
    assert.deepEqual(reopened.rounds, done.rounds);
    assert.deepEqual(reopened.candidates, done.candidates);
    assert.deepEqual(
        reopened.agreements[0].snapshot,
        done.agreements[0].snapshot,
    );
    await a.write(cancelled + "/commands", {
        ...operation(),
        revision: transfer.revision,
        type: "restore",
    });
    assert.equal((await a.read<ItemDetail>(cancelled)).status, "working");
});

test("S05: disable respects sole ownership in another team; concurrent departures leave one active owner", async (t) => {
    const db = await database(t);
    const { a, b, api, workspaceId, executorId } = await threePeople(t, db);
    const { id } = await b.write("/teams", { name: "独立团队" });
    await rejected(
        await a.post(`/workspaces/${workspaceId}/disable`, {
            userId: executorId,
        }),
        422,
        "INVALID_TRANSITION",
    );
    const other = api.client();
    const invite = await b.invite(id);
    await other.write("/redeem", { ...account("合伙人"), token: invite.token });
    const path = `/workspaces/${id}`;
    await b.write(path + "/owners", {
        ...operation(),
        toId: (await other.who()).user!.id,
    });
    const users = [b, other];
    const attempts = await Promise.all(
        users.map((u) => u.post(path + "/leave", operation())),
    );
    assert.equal(attempts.filter((r) => r.ok).length, 1);
    const remaining = attempts.findIndex((r) => !r.ok);
    assert.ok([409, 422].includes(attempts[remaining].status));
    await rejected(
        await users[remaining].post(path + "/leave", operation()),
        422,
        "INVALID_TRANSITION",
    );
    assert.equal(
        (await users[remaining].who()).workspaces.find((w) => w.id === id)
            ?.role,
        "owner",
    );
});

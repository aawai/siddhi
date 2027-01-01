import assert from "node:assert/strict";
import { test } from "node:test";
import type { DocumentDetail } from "../../shared/documents.ts";
import { comments } from "../../shared/graph.ts";
import type { ItemDetail } from "../../shared/items.ts";
import {
    reviewContext,
    reviewPage,
    reviewResults,
    type ReviewAction,
    type ReviewEntry,
    type ReviewRow,
} from "../../shared/reviews.ts";
import { database } from "../support/database.ts";
import { rejected, threePeople } from "../support/identity.ts";
import { selection, baseline, firstDraft } from "../support/delivery.ts";

type Actor = { write: (path: string, body: object) => Promise<unknown> };
const entry = (
    row: ReviewRow,
    action: ReviewAction,
    body: string,
): ReviewEntry => ({
    basis: row.basis,
    action,
    body,
    operationId: crypto.randomUUID(),
});
async function batch(actor: Actor, ...entries: ReviewEntry[]) {
    return reviewResults.parse(await actor.write("/reviews/batch", { entries }))
        .results;
}

test("M2-02 | review comments retain the question independently of neighboring source annotations", async (t) => {
    const db = await database(t);
    const people = await threePeople(t, db);
    const { a, b, c, workspaceId, projectId } = people;
    const flow = await selection(people, "评论与批注");
    const path = flow.path + "/comments";
    const { revision, quote } = flow.source;
    await a.write(path, {
        operationId: crypto.randomUUID(),
        revision: 1,
        body: "原文批注",
        annotation: {
            kind: "source",
            revision,
            start: 0,
            end: quote.length,
            quote,
        },
    });
    const row = reviewPage.parse(
        await b.read(`/workspaces/${workspaceId}/reviews`),
    ).rows[0];
    assert.equal(row.projectId, projectId);
    const note = entry(row, "comment", "请看这个问题");
    const [sent] = await batch(b, note);
    assert.ok(sent.ok);
    assert.deepEqual((await batch(b, note))[0], sent);
    const thread = comments.parse(await a.read(path));
    assert.equal(thread.length, 2);
    const original = thread.find((r) => r.body === "原文批注")!;
    assert.equal(original.questionId, null);
    assert.deepEqual(original.annotation, {
        kind: "source",
        source: flow.source,
    });
    const linked = thread.find((r) => r.body === note.body)!;
    assert.equal(linked.questionId, flow.questionId);
    assert.equal(linked.annotation, null);
    await a.write(path, {
        operationId: crypto.randomUUID(),
        revision: sent.receipt.revision,
        body: "已查看",
        parentId: linked.id,
    });
    assert.equal(
        comments.parse(await b.read(path)).find((r) => r.body === "已查看")
            ?.parentId,
        linked.id,
    );
    await rejected(await c.send(path), 404, "NOT_FOUND");
});

test("M2-02 | reopening an optional question outside the agreement does not block verification, submission or approval", async (t) => {
    const db = await database(t);
    const people = await threePeople(t, db);
    const { a, b, executorId, workspaceId } = people;
    const flow = await selection(people, "可选补充");
    await flow.agree();
    await flow.send(a, {
        type: "ask",
        body: "补充材料",
        blocking: false,
        respondentId: executorId,
    });
    await flow.send(b, flow.candidate(firstDraft));
    const load = async () =>
        reviewPage
            .parse(
                await a.read(`/workspaces/${workspaceId}/reviews?filter=all`),
            )
            .rows.find((r) => !r.blocking)!;
    assert.ok(
        (await batch(a, entry(await load(), "reopen", "可稍后补充")))[0].ok,
    );
    assert.equal((await load()).disputed, true);
    const command = async (data: object) =>
        a.write(flow.path + "/commands", {
            ...data,
            revision: (await flow.read()).revision,
            operationId: crypto.randomUUID(),
        });
    for (const index of [0, 1, 2])
        await b.write(flow.path + "/commands", {
            ...flow.verify(index),
            revision: (await flow.read()).revision,
            operationId: crypto.randomUUID(),
        });
    await b.write(flow.path + "/commands", {
        ...flow.review(),
        revision: (await flow.read()).revision,
        operationId: crypto.randomUUID(),
    });
    const ready = await flow.read();
    assert.ok(ready.roundId);
    assert.ok(
        (await batch(a, entry(await load(), "reopen", "再核对材料")))[0].ok,
    );
    assert.equal((await flow.read()).roundId, ready.roundId);
    await command({ type: "accept", baseline: baseline(ready) });
    assert.equal((await flow.read()).acceptedId, ready.candidateId);
});

test("M2-02 | unordered legacy replies are peers and M1 decisions compare against the audited item revision", async (t) => {
    const db = await database(t);
    const people = await threePeople(t, db);
    const { a, b, workspaceId, executorId, scope } = people;
    const { id } = await a.write("/items", {
        ...scope,
        title: "历史复核",
        operationId: crypto.randomUUID(),
        question: {
            respondentId: executorId,
            blocking: true,
            body: "历史问题",
        },
    });
    const url = `/workspaces/${workspaceId}/reviews?filter=`;
    const load = async (filter = "all") =>
        reviewPage.parse(await a.read(url + filter)).rows[0];
    const { questionId } = (await load()).basis;
    const path = "/items/" + id;
    for (const body of ["旧说明甲", "旧说明乙"])
        await b.write(path + "/commands", {
            type: "answer",
            body,
            questionId,
            operationId: crypto.randomUUID(),
            revision: (await load()).basis.revision,
        });
    await db.pool.query(
        "update answers set item_revision=0 where question_id=$1",
        [questionId],
    );
    const history = await load("answered");
    assert.equal(history.unorderedAnswers, true);
    assert.equal(history.answer, null);
    assert.equal(history.needsAnswer, false);
    const context = reviewContext.parse(
        await a.read(
            `${path}/reviews/${questionId}?revision=${history.basis.revision}`,
        ),
    );
    assert.deepEqual(
        new Set(context.replies.map((r) => r.body)),
        new Set(["旧说明甲", "旧说明乙"]),
    );
    assert.ok(context.replies.every((r) => r.itemRevision === null));
    assert.ok((await batch(b, entry(history, "answer", "升级后答复")))[0].ok);
    const current = await load();
    assert.equal(current.answer?.body, "升级后答复");
    assert.equal(current.unorderedAnswers, false);
    await a.write(path + "/commands", {
        type: "decide",
        questionId,
        operationId: crypto.randomUUID(),
        revision: current.basis.revision,
        predecessorId: null,
        sourceRevision: null,
        body: "原正式决定",
    });
    // M1 wrote item.decide and its audit event, but not question_reviews.
    await db.pool.query("delete from question_reviews where question_id=$1", [
        questionId,
    ]);
    const prior = await load();
    assert.equal(prior.newAnswer, false);
    assert.equal(await load("pending"), undefined);
    assert.ok((await batch(b, entry(prior, "answer", "决定后补充")))[0].ok);
    const changed = await load("pending");
    assert.equal(changed.newAnswer, true);
    assert.equal(changed.decision?.body, "原正式决定");
    assert.ok((await batch(a, entry(changed, "maintain", "维持原判")))[0].ok);
    assert.equal((await load()).newAnswer, false);
});

test("M2-02 | explicit conflict invalidates an open round and requires a new reply before maintaining or superseding", async (t) => {
    const db = await database(t);
    const people = await threePeople(t, db);
    const { a, b, c, workspaceId } = people;
    const flow = await selection(people, "旧回执");
    await flow.agree();
    await flow.send(b, flow.candidate(firstDraft));
    const ready = await flow.checkAndSend();
    const url = `/workspaces/${workspaceId}/reviews?filter=all`;
    const load = async () => reviewPage.parse(await a.read(url)).rows[0];
    const old = await load();
    assert.equal(old.implementation?.decisionId, old.basis.predecessorId);
    const conflict = entry(old, "conflict", "两份说明不一致，请明确");
    assert.equal((await batch(b, conflict))[0].ok, false);
    assert.equal((await batch(c, conflict))[0].ok, false);
    const [marked] = await batch(a, conflict);
    assert.ok(marked.ok);
    assert.deepEqual((await batch(a, conflict))[0], marked);
    assert.deepEqual(
        await a.read(
            `/workspaces/${workspaceId}/receipts/item.review/${conflict.operationId}`,
        ),
        marked.receipt,
    );
    const path = "/items/" + old.basis.itemId;
    const command = async (body: object) =>
        a.post(path + "/commands", {
            revision: (await load()).basis.revision,
            operationId: crypto.randomUUID(),
            ...body,
        });
    const item = await a.read<ItemDetail>(path);
    assert.equal(item.rounds[0].status, "invalidated");
    assert.equal(item.roundId, null);
    assert.equal(item.status, "working");
    assert.equal(
        (await command({ type: "accept", baseline: baseline(ready) })).ok,
        false,
    );
    await rejected(await command(flow.proposal()), 422, "INVALID_TRANSITION");
    await rejected(await command(flow.decision()), 422, "INVALID_TRANSITION");
    const disputed = await load();
    assert.equal(disputed.needsAnswer, true);
    assert.equal(disputed.disputed, true);
    const denied = await batch(
        a,
        entry(disputed, "maintain", "直接通过"),
        entry(disputed, "decide", "跳过答复"),
    );
    for (const r of denied) {
        assert.ok(!r.ok);
        assert.match(r.message, /冲突/);
    }
    assert.ok(
        (await batch(b, entry(disputed, "answer", "明确核对原操作")))[0].ok,
    );
    const replied = await load();
    assert.equal(replied.disputed, true);
    assert.equal(replied.needsAnswer, false);
    assert.ok(
        (await batch(a, entry(replied, "maintain", "核实说明不改变原判")))[0]
            .ok,
    );
    const maintained = await load();
    assert.equal(maintained.basis.predecessorId, old.basis.predecessorId);
    assert.equal(maintained.disputed, false);
    assert.ok(
        (await batch(a, entry(maintained, "reopen", "请补充冲突处理")))[0].ok,
    );
    assert.ok(
        (
            await batch(
                b,
                entry(await load(), "answer", "保留草稿，交给用户核对"),
            )
        )[0].ok,
    );
    assert.ok(
        (await batch(a, entry(await load(), "decide", "必须保留冲突草稿")))[0]
            .ok,
    );
    const changed = await load();
    assert.equal(changed.disputed, false);
    assert.notEqual(changed.basis.predecessorId, old.basis.predecessorId);
    assert.equal(changed.staleImplementation, true);
    assert.equal(changed.implementation?.decisionId, old.basis.predecessorId);
    const context = reviewContext.parse(
        await b.read(
            `${path}/reviews/${flow.questionId}?revision=${changed.basis.revision}`,
        ),
    );
    assert.deepEqual(
        context.replies.map((v) => v.body),
        [
            "保留草稿，交给用户核对",
            "明确核对原操作",
            "先查保存回执，再决定是否重试。",
        ],
    );
    assert.deepEqual(
        context.reviews.map((v) => v.action),
        ["resolved", "reopen", "maintain", "conflict", "resolved"],
    );
    assert.equal(context.decisions.length, 2);
    assert.equal(context.blocks[0].selected, true);
    assert.equal((await db.pool.query("select from signatures")).rowCount, 0);
});

test("M2-02 | mixed batch commits siblings once, checks exact content, authorization, source and predecessor independently", async (t) => {
    const db = await database(t);
    const people = await threePeople(t, db);
    const { a, b, c, workspaceId, projectId, scope, actorId } = people;
    const flow = await selection(people, "原文核对");
    await flow.send(b, {
        type: "answer",
        questionId: flow.questionId,
        body: "第一份答复",
    });
    await flow.send(b, {
        type: "answer",
        questionId: flow.questionId,
        body: "不同措辞不等于矛盾",
    });
    const question = { respondentId: actorId, blocking: true, body: "问题一" };
    const { id } = await a.write("/items", {
        ...scope,
        title: "同一事项",
        question,
        operationId: crypto.randomUUID(),
    });
    await a.write(`/items/${id}/commands`, {
        ...question,
        type: "ask",
        body: "问题二",
        revision: 1,
        operationId: crypto.randomUUID(),
    });
    const path = `/workspaces/${workspaceId}/reviews`;
    assert.deepEqual(await c.read(path), { rows: [], total: 0 });
    await rejected(
        await c.send(path + "?projectId=" + projectId),
        404,
        "NOT_FOUND",
    );
    const load = async () =>
        reviewPage.parse(
            await a.read(`${path}?projectId=${projectId}&filter=all`),
        ).rows;
    const [source, first, second] = await load();
    assert.equal(source.disputed, false);
    const decide = entry(source, "decide", "先核对回执");
    const one = entry(first, "answer", "答复一");
    const two = entry(second, "answer", "答复二");
    const mixed = [
        entry(first, "answer", " "),
        entry(first, "decide", "未答不能决定"),
        one,
        two,
        { ...decide, basis: { ...decide.basis, sourceDigest: "0".repeat(64) } },
        {
            ...decide,
            basis: { ...decide.basis, predecessorId: first.basis.itemId },
        },
        { ...decide, basis: { ...decide.basis, digest: "0".repeat(64) } },
        decide,
        entry(source, "comment", "旧页的评论"),
    ];
    const results = await batch(a, ...mixed);
    assert.deepEqual(
        results.map((r) => (r.ok ? r.receipt.revision : r.code)),
        [
            "INVALID_INPUT",
            "INVALID_TRANSITION",
            3,
            4,
            "SOURCE_STALE",
            "DECISION_STALE",
            "REVIEW_STALE",
            4,
            "ITEM_STALE",
        ],
    );
    assert.deepEqual(await batch(a, one, two, decide), [
        results[2],
        results[3],
        results[7],
    ]);
    const [collision] = await batch(a, { ...one, body: "异内容重放" });
    assert.ok(!collision.ok);
    assert.equal(collision.code, "IDEMPOTENCY_CONFLICT");
    const log = await db.pool.query(
        `select a.details from audit a join outbox o on o.audit_id=a.id where command='item.review'`,
    );
    assert.equal(log.rowCount, 3);
    assert.doesNotMatch(JSON.stringify(log.rows), /答复一|先核对回执/);
    const [decided] = await load();
    const docPath = "/documents/" + flow.source.documentId;
    const doc = await a.read<DocumentDetail>(docPath);
    await b.write(docPath, {
        operationId: crypto.randomUUID(),
        base: { revision: doc.revision, digest: doc.digest },
        title: "新修订",
        body: doc.body,
    });
    const [stale] = await batch(
        a,
        entry(decided, "maintain", "不能用旧页确认"),
    );
    assert.ok(!stale.ok);
    assert.equal(stale.code, "SOURCE_STALE");
    assert.equal((await load())[0].staleSource, true);
    await a.write("/items/" + decided.basis.itemId + "/commands", {
        type: "reselect",
        operationId: crypto.randomUUID(),
        revision: decided.basis.revision,
        source: { ...flow.source, revision: 2 },
    });
    const [relocated] = await load();
    assert.equal(relocated.staleDecision, true);
    assert.equal(relocated.needsAnswer, true);
    assert.ok((await batch(b, entry(relocated, "answer", "核对新原文")))[0].ok);
    const [oldDecision] = await batch(
        a,
        entry((await load())[0], "maintain", "直接沿用"),
    );
    assert.ok(!oldDecision.ok);
    assert.match(oldDecision.message, /旧原文/);
    assert.equal(
        (await a.read<ItemDetail>("/items/" + id)).questions[1].answers.length,
        1,
    );
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { comments, graph, targets } from "../../shared/graph.ts";
import { conditionReport } from "../../shared/suggestions.ts";
import type { ItemDetail, Receipt } from "../../shared/items.ts";
import { database } from "../support/database.ts";
import { threePeople, rejected } from "../support/identity.ts";
import { baseline, selection, rule } from "../support/delivery.ts";

const command = (revision: number, body: object) => ({
    revision,
    ...body,
    operationId: crypto.randomUUID(),
});
test("S03: concurrent mixed cycles, atomic assignment, optional branches and transitive acceptance gates", async (t) => {
    const db = await database(t);
    const people = await threePeople(t, db);
    const { a, b, c, scope, executorId, outsiderId } = people;
    const create = (title: string, values: object = {}) =>
        a.write<Receipt>("/items", {
            ...scope,
            ...values,
            title,
            operationId: crypto.randomUUID(),
        });
    const [root, mid, leaf, independent] = await Promise.all(
        ["发布包", "校对", "终稿", "独立分支"].map((title) => create(title)),
    );
    const path = (item: Pick<Receipt, "id">) => "/items/" + item.id;
    const detail = (item: Pick<Receipt, "id">) =>
        a.read<ItemDetail>(path(item));
    const edges = async (item: Receipt) =>
        graph.parse(await a.read(path(item) + "/graph")).edges;
    const link = (
        item: Receipt,
        target: Receipt,
        relation: string,
        required = true,
    ) =>
        a.post(
            path(item) + "/edges",
            command(item.revision, { targetId: target.id, relation, required }),
        );
    const action = (
        item: Pick<Receipt, "id" | "revision">,
        type: string,
        body: object = {},
    ) =>
        a.post(
            path(item) + "/commands",
            command(item.revision, { type, ...body }),
        );
    const accepted = async (item: Pick<Receipt, "id" | "revision">) => {
        await a.json(await action(item, "submit", { body: "已核对交付正文" }));
        const review = await detail(item);
        await a.json(
            await action(review, "accept", { baseline: baseline(review) }),
        );
        return detail(item);
    };
    const [x, y, z] = await Promise.all([
        create("分支甲"),
        create("分支乙"),
        create("分支丙"),
    ]);
    await a.json(await link(x, y, "child"));
    const raced = await Promise.all([
        link(y, z, "requires"),
        link(z, x, "child", false),
    ]);
    assert.deepEqual(raced.map((r) => r.status).sort(), [200, 422]);
    await rejected(
        raced.find((r) => !r.ok)!,
        422,
        "INVALID_TRANSITION",
    );
    await rejected(
        await link(root, root, "requires"),
        422,
        "INVALID_TRANSITION",
    );
    const other = await create("其他空间", {
        workspaceId: people.owner.workspaces.find((w) => w.personal)!.id,
        projectId: null,
    });
    await rejected(await link(root, other, "requires"), 404, "NOT_FOUND");
    const root2 = await a.json<Receipt>(await link(root, mid, "requires"));
    await rejected(await link(root2, mid, "child"), 422, "INVALID_TRANSITION");
    const mid2 = await a.json<Receipt>(await link(mid, leaf, "child"));
    await rejected(
        await action(mid2, "submit", { body: "尚未交付" }),
        422,
        "INVALID_TRANSITION",
    );
    assert.deepEqual((await detail(mid)).rounds, []);
    const branch = await a.json<Receipt>(
        await link(independent, leaf, "child", false),
    );
    assert.equal((await accepted(branch)).status, "done");
    const signed = await accepted(leaf);
    assert.equal((await detail(mid)).status, "pending");
    const midSigned = await accepted(mid2);
    assert.equal((await edges(root))[0].ready, true);
    const rootReview = await a.json<Receipt>(
        await action(root2, "submit", { body: "待验收的发布包" }),
    );
    const before = await detail(root);
    await a.json(await action(signed, "reopen"));
    await rejected(
        await action(rootReview, "accept", { baseline: baseline(before) }),
        422,
        "INVALID_TRANSITION",
    );
    assert.equal((await edges(root))[0].ready, false);
    assert.deepEqual((await detail(mid)).rounds, midSigned.rounds);
    assert.deepEqual((await detail(leaf)).rounds, signed.rounds);
    assert.deepEqual((await detail(root)).rounds, before.rounds);

    const leafV2 = await accepted(await detail(leaf));
    assert.notEqual(leafV2.acceptedId, signed.acceptedId);
    assert.equal((await edges(root))[0].ready, false);
    await rejected(
        await action(rootReview, "accept", { baseline: baseline(before) }),
        422,
        "INVALID_TRANSITION",
    );
    await a.json(await action(midSigned, "reopen"));
    const midV2 = await accepted(await detail(mid));
    assert.deepEqual(midV2.rounds[0], midSigned.rounds[0]);
    await a.write(
        path(leaf) + "/transfer-owner",
        command(leafV2.revision, {
            toId: executorId,
            progress: "终稿已交付",
            blockers: "",
            next: "保存签署记录",
        }),
    );
    const transferred = await detail(leaf);
    assert.equal(transferred.agreementId, null);
    assert.deepEqual(transferred.rounds, leafV2.rounds);
    assert.equal((await edges(mid))[0].ready, true);
    assert.equal((await edges(root))[0].ready, true);
    await rejected(
        await action(rootReview, "accept", { baseline: baseline(before) }),
        409,
        "SIGNATURE_STALE",
    );
    assert.deepEqual((await detail(root)).rounds, before.rounds);
    const renewed = await accepted(rootReview);
    assert.equal(renewed.rounds[0].status, "invalidated");
    assert.equal(renewed.rounds[1].status, "signed");
    assert.notEqual(renewed.acceptedId, before.candidateId);

    const parent = await create("团队分工");
    const split = command(1, {
        title: "排查设备兼容",
        description: "移动端",
        assigneeId: executorId,
        required: true,
    });
    const splitPath = path(parent) + "/decompose";
    await rejected(await b.post(splitPath, split), 403, "FORBIDDEN");
    await rejected(
        await a.post(splitPath, { ...split, assigneeId: outsiderId }),
        404,
        "NOT_FOUND",
    );
    const result = await a.write<Receipt>(splitPath, split);
    assert.deepEqual(await a.write(splitPath, split), result);
    await rejected(
        await a.post(splitPath, { ...split, title: "不同子项" }),
        409,
        "IDEMPOTENCY_CONFLICT",
    );
    const children = await edges(parent);
    assert.equal(children.length, 1);
    assert.equal(children[0].assigneeId, executorId);
    assert.equal(children[0].required, true);
    const childPath = "/items/" + children[0].id;
    const child = await b.read<ItemDetail>(childPath);
    assert.equal(child.kind, "standard");
    assert.equal(child.ownerId, people.actorId);
    assert.equal(child.description, "移动端");
    assert.equal(
        graph.parse(await b.read(childPath + "/graph")).edges[0].incoming,
        true,
    );
    await rejected(await c.send(childPath + "/graph"), 404, "NOT_FOUND");
    await a.write(
        path(parent) + "/unlink",
        command(result.revision, { targetId: child.id }),
    );
    assert.deepEqual(await edges(parent), []);
    assert.equal((await detail(child)).id, child.id);
    const shared = await create("可见父项", { projectId: null });
    await a.json(await link(shared, parent, "child"));
    assert.deepEqual(
        graph.parse(await c.read(path(shared) + "/graph")).edges,
        [],
    );
    assert.ok(
        !targets
            .parse(await a.read(path(shared) + "/graph/targets?q=团队分工"))
            .some((v) => v.id === parent.id),
    );
});

test("S03: replacing a signed prerequisite requires fresh parent evidence and signatures", async (t) => {
    const people = await threePeople(t, await database(t));
    const { a, b, scope, executorId } = people;
    const child = await a.write<Receipt>("/items", {
        ...scope,
        title: "交付清单",
        operationId: crypto.randomUUID(),
    });
    const childPath = "/items/" + child.id;
    async function deliver(revision: number, body: string) {
        await a.write(
            childPath + "/commands",
            command(revision, { type: "submit", body }),
        );
        const review = await a.read<ItemDetail>(childPath);
        return a.write<Receipt>(
            childPath + "/commands",
            command(review.revision, {
                type: "accept",
                baseline: baseline(review),
            }),
        );
    }
    const first = await deliver(child.revision, "第一版");
    const flow = await selection(people, "复核交付清单");
    await flow.agree();
    const draft = await flow.send(a, {
        ...flow.proposal(),
        signerIds: [executorId],
    });
    const agreementId = draft.agreements.at(-1)!.id;
    await flow.send(a, { type: "requestConfirmation", agreementId });
    await flow.send(a, { type: "activate", agreementId });
    const candidate = await flow.send(b, flow.candidate("逐条核对清单"));
    await a.write(
        flow.path + "/edges",
        command(candidate.revision, {
            targetId: child.id,
            relation: "requires",
            required: true,
        }),
    );
    const post = async (actor: typeof a, input: object) =>
        actor.post(
            flow.path + "/commands",
            command((await flow.read()).revision, input),
        );
    async function proof(index: number) {
        const { checks } = conditionReport.parse(
            await b.read(flow.path + "/condition-review"),
        );
        return {
            ...flow.verify(index),
            dependencyDigest: checks[index].dependencyDigest,
        };
    }
    async function verify() {
        for (const index of draft.agreements.at(-1)!.conditions.keys())
            await b.json(await post(b, await proof(index)));
        await b.json(await post(b, flow.review()));
        return flow.read();
    }
    for (const index of draft.agreements.at(-1)!.conditions.keys())
        await b.json(await post(b, await proof(index)));
    const beforeReview = await a.write<Receipt>(
        childPath + "/commands",
        command(first.revision, { type: "reopen" }),
    );
    const second = await deliver(beforeReview.revision, "第二版");
    await rejected(await post(b, flow.review()), 422, "INVALID_TRANSITION");
    await b.json(await post(b, await proof(0)));
    await rejected(await post(b, flow.review()), 422, "INVALID_TRANSITION");
    assert.deepEqual((await flow.read()).rounds, []);
    const round = await verify();
    const accept = { type: "accept", baseline: baseline(round) };
    await a.json(await post(a, accept));
    const partial = await flow.read();
    const reopened = await a.write<Receipt>(
        childPath + "/commands",
        command(second.revision, { type: "reopen" }),
    );
    await deliver(reopened.revision, "修订版");
    await rejected(await post(b, accept), 409, "SIGNATURE_STALE");
    assert.deepEqual((await flow.read()).rounds, partial.rounds);
    await a.json(await post(a, { type: "cancel" }));
    await a.json(await post(a, { type: "restore" }));
    await rejected(await post(b, flow.review()), 422, "INVALID_TRANSITION");
    const next = await verify();
    assert.deepEqual(next.rounds[0].signatures, partial.rounds[0].signatures);
    assert.equal(next.rounds[0].status, "invalidated");
    assert.notEqual(
        next.rounds[1].evidence[0].id,
        round.rounds[0].evidence[0].id,
    );
    const renewed = { type: "accept", baseline: baseline(next) };
    await b.json(await post(b, renewed));
    assert.equal((await flow.read()).deliveredId, null);
    await a.json(await post(a, renewed));
    assert.equal((await flow.read()).deliveredId, candidate.candidateId);
});

test("S03: owner choices, scoped replies and mentions, immutable source and candidate offsets", async (t) => {
    const db = await database(t);
    const people = await threePeople(t, db);
    const { a, b, c, actorId, executorId, outsiderId } = people;
    const i = await selection(people, "统一回执处理");
    const other = await selection(people, "其他事项");
    const read = async () => graph.parse(await a.read(i.path + "/graph"));
    const discussion = async () =>
        comments.parse(await b.read(i.path + "/comments"));
    const post = async (suffix: string, data: object, actor = a) =>
        actor.write<Receipt>(
            i.path + "/" + suffix,
            command((await i.read()).revision, data),
        );
    await post(
        "alternatives",
        { title: "主动核对", body: "直接检查操作记录" },
        b,
    );
    await post("alternatives", { title: "人工跟踪", body: "列出待查事项" });
    const [one, two] = (await read()).alternatives;
    assert.equal(one.authorId, executorId);
    const decision = command((await i.read()).revision, {
        alternativeId: two.id,
        reason: "方便排查",
    });
    await rejected(
        await b.post(i.path + "/choices", decision),
        403,
        "FORBIDDEN",
    );
    await rejected(
        await a.post(other.path + "/choices", { ...decision, revision: 1 }),
        404,
        "NOT_FOUND",
    );
    await a.write(i.path + "/choices", decision);
    await post("choices", {
        alternativeId: one.id,
        reason: "及时阻止重复提交",
    });
    assert.deepEqual(
        (await read()).choices.map((c) => [
            c.alternativeId,
            c.reason,
            c.deciderId,
        ]),
        [
            [one.id, "及时阻止重复提交", actorId],
            [two.id, "方便排查", actorId],
        ],
    );
    const annotation = {
        kind: "source",
        revision: 1,
        start: 2,
        end: 4,
        quote: rule.slice(2, 4),
    };
    const path = i.path + "/comments";
    const first = command((await i.read()).revision, {
        body: "这里如何确认？",
        mentions: [executorId],
        annotation,
    });
    await rejected(
        await a.post(path, {
            ...first,
            annotation: { ...annotation, quote: "伪造" },
        }),
        422,
        "INVALID_TRANSITION",
    );
    await rejected(
        await a.post(path, { ...first, mentions: [outsiderId] }),
        404,
        "NOT_FOUND",
    );
    const sent = await a.write<Receipt>(path, first);
    assert.deepEqual(await a.write(path, first), sent);
    const [comment] = await discussion();
    assert.deepEqual(comment.annotation, {
        kind: "source",
        source: { ...i.source, start: 2, end: 4, quote: annotation.quote },
    });
    assert.deepEqual(comment.mentions, [executorId]);
    await rejected(
        await b.post(
            other.path + "/comments",
            command(1, { body: "跨项回复", parentId: comment.id }),
        ),
        404,
        "NOT_FOUND",
    );
    await post("comments", { body: "按操作编号查询", parentId: comment.id }, b);
    assert.equal((await discussion())[1].parentId, comment.id);
    assert.deepEqual((await i.read()).questions[0].answers, []);
    await rejected(await c.send(path), 404, "NOT_FOUND");
    const events = await db.pool.query(
        `select a.details from audit a join outbox o on o.audit_id=a.id where a.command='item.comment' and a.resource_id=$1 and a.operation_id=$2`,
        [i.id, first.operationId],
    );
    assert.deepEqual(events.rows, [
        { details: { commentId: comment.id, revision: sent.revision } },
    ]);
    const agreed = await other.agree();
    const candidate = await other.send(
        b,
        other.candidate("先核对原操作，核对后再处理。"),
    );
    const note = {
        kind: "candidate",
        candidateId: candidate.candidateId,
        start: 1,
        end: 3,
        quote: "核对",
    };
    await rejected(
        await a.post(
            path,
            command((await i.read()).revision, {
                body: "跨项批注",
                annotation: note,
            }),
        ),
        404,
        "NOT_FOUND",
    );
    await a.write(
        other.path + "/comments",
        command(candidate.revision, {
            body: "核对后再决定重试",
            annotation: note,
        }),
    );
    const local = comments.parse(await b.read(other.path + "/comments"));
    assert.deepEqual(local[0].annotation, { ...note, version: 1 });
    assert.equal((await other.read()).agreementId, agreed.agreementId);
    for (const index of agreed.agreements[0].conditions.keys()) {
        await b.write(
            other.path + "/commands",
            command((await other.read()).revision, other.verify(index)),
        );
    }
    const linked = await a.write<Receipt>(
        other.path + "/edges",
        command((await other.read()).revision, {
            targetId: i.id,
            relation: "child",
            required: true,
        }),
    );
    await rejected(
        await b.post(
            other.path + "/commands",
            command(linked.revision, other.review()),
        ),
        422,
        "INVALID_TRANSITION",
    );
    assert.deepEqual((await other.read()).rounds, []);
    const unlinked = await a.write<Receipt>(
        other.path + "/unlink",
        command(linked.revision, { targetId: i.id }),
    );
    await b.write(
        other.path + "/commands",
        command(unlinked.revision, other.review()),
    );
    const review = await other.read();
    await a.write(
        other.path + "/commands",
        command(review.revision, {
            type: "accept",
            baseline: baseline(review),
        }),
    );
    const signed = await other.read();
    await post("edges", {
        targetId: other.id,
        relation: "requires",
        required: true,
    });
    assert.equal((await read()).edges[0].ready, true);
    const documentPath = "/documents/" + other.source.documentId;
    const doc = await a.read<{
        title: string;
        digest: string;
        revision: number;
    }>(documentPath);
    await a.write(documentPath, {
        operationId: crypto.randomUUID(),
        title: doc.title,
        base: { revision: doc.revision, digest: doc.digest },
        body: {
            type: "doc",
            content: [
                {
                    type: "paragraph",
                    attrs: { blockId: other.source.blockId },
                    content: [
                        { type: "text", text: "保存操作必须经过人工审批" },
                    ],
                },
            ],
        },
    });
    assert.equal((await read()).edges[0].ready, false);
    assert.deepEqual((await other.read()).rounds, signed.rounds);
});

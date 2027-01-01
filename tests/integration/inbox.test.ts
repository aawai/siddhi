import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
    inboxSnapshot,
    type InboxSnapshot,
    type InboxView,
} from "../../shared/inbox.ts";
import type { DocumentDetail } from "../../shared/documents.ts";
import type { ItemDetail } from "../../shared/items.ts";
import { graph } from "../../shared/graph.ts";
import { startInbox } from "../../src/inbox/dispatch.ts";
import { audit } from "../../src/write.ts";
import { database } from "../support/database.ts";
import { threePeople, rejected } from "../support/identity.ts";
import { baseline, firstDraft, selection } from "../support/delivery.ts";

function stream(path: string, { epoch, cursor, stamp }: InboxSnapshot) {
    return path + "/events?" + new URLSearchParams({ epoch, cursor, stamp });
}
async function eventually<T>(
    get: () => Promise<T>,
    ready: (state: T) => boolean,
) {
    const deadline = performance.now() + 6000;
    let state = await get();
    while (!ready(state) && performance.now() < deadline) {
        await sleep(30);
        state = await get();
    }
    assert.ok(ready(state), JSON.stringify(state));
    return state;
}

test("inbox: a new answer and a relocated source reopen the correct question duties", async (t) => {
    const db = await database(t);
    const people = await threePeople(t, db);
    const { a, b, c, workspaceId } = people;
    const flow = await selection(people, "原文调整");
    const hash = "question-" + flow.questionId;
    const path = `/workspaces/${workspaceId}/inbox?view=`;
    async function duties(respond: boolean, decide: boolean) {
        const questions = inboxSnapshot.parse(await b.read(path + "questions"));
        const review = inboxSnapshot.parse(await a.read(path + "review"));
        assert.deepEqual(
            questions.entries.map((row) => row.hash),
            respond ? [hash] : [],
        );
        assert.deepEqual(
            review.entries.map((row) => row.hash),
            decide ? [hash] : [],
        );
    }
    const answer = {
        type: "answer" as const,
        questionId: flow.questionId,
        body: "先核对回执",
    };
    await flow.send(b, answer);
    await flow.send(a, flow.decision());
    await duties(false, false);
    await flow.send(b, { ...answer, body: "还需要核对远端修订" });
    await duties(false, true);
    await flow.send(a, flow.decision());
    await duties(false, false);
    const document = "/documents/" + flow.source.documentId;
    const { revision, digest, body } = await b.read<DocumentDetail>(document);
    const inbox = `/workspaces/${workspaceId}/inbox`;
    const stop = startInbox(db.pool);
    try {
        const before = await eventually(
            async () => inboxSnapshot.parse(await a.read(path + "review")),
            (s) => s.delivery?.pending === 0,
        );
        assert.deepEqual(
            inboxSnapshot.parse(await a.read(path + "recent")).entries,
            [],
        );
        const hidden = inboxSnapshot.parse(await c.read(inbox));
        const live = await a.send(stream(inbox, before), {
            signal: AbortSignal.timeout(5000),
        });
        await b.write(document, {
            operationId: crypto.randomUUID(),
            base: { revision, digest },
            title: "新修订",
            body,
        });
        assert.match(await live.text(), /event: invalidate/);
        await duties(false, true);
        const stillHidden = inboxSnapshot.parse(await c.read(inbox));
        assert.deepEqual(
            [stillHidden.cursor, stillHidden.stamp],
            [hidden.cursor, hidden.stamp],
        );
    } finally {
        await stop();
    }
    await flow.send(a, {
        type: "reselect",
        source: { ...flow.source, revision: revision + 1 },
    });
    await duties(true, false);
    await flow.send(b, { ...answer, body: "依据新版核对回执" });
    await duties(false, true);
});

test("inbox: initial child assignment covers later plans; answer transfer notifies only the current respondent", async (t) => {
    const db = await database(t);
    const { a, b, scope, workspaceId, actorId, executorId } = await threePeople(
        t,
        db,
    );
    const parent = await a.write("/items", {
        ...scope,
        operationId: crypto.randomUUID(),
        title: "计划",
        question: { body: "何时完成？", blocking: true, respondentId: actorId },
    });
    const path = "/items/" + parent.id;
    await a.write(path + "/decompose", {
        operationId: crypto.randomUUID(),
        revision: 1,
        title: "补充样例",
        description: "核对案例",
        assigneeId: executorId,
        required: true,
    });
    const child = graph.parse(await a.read(path + "/graph")).edges[0];
    await a.write("/items/" + child.id + "/planning", {
        operationId: crypto.randomUUID(),
        revision: 1,
        change: { priority: 2 },
    });
    const inbox = `/workspaces/${workspaceId}/inbox`;
    const stop = startInbox(db.pool);
    try {
        const flush = async () => {
            await eventually(
                async () => inboxSnapshot.parse(await a.read(inbox)),
                (s) => s.delivery?.pending === 0,
            );
            return inboxSnapshot.parse(await b.read(inbox)).entries;
        };
        const transfer = async (toId: string) => {
            const item = await a.read<ItemDetail>(path);
            const questionId = item.questions[0].id;
            await a.write(path + "/transfer-answer", {
                operationId: crypto.randomUUID(),
                revision: item.revision,
                questionId,
                toId,
            });
            return "question-" + questionId;
        };
        const hash = await transfer(executorId);
        const entries = await flush();
        assert.deepEqual(
            entries
                .filter((row) => row.id === child.id)
                .map((row) => row.unread),
            [true, true],
        );
        assert.deepEqual(
            entries
                .filter((row) => row.id === parent.id)
                .map((row) => row.hash),
            [hash],
        );
        await transfer(actorId);
        assert.ok((await flush()).every((row) => row.id !== parent.id));
    } finally {
        await stop();
    }
});

test("S05: snapshot and SSE recover committed events in cursor order, recheck current grants and isolate read marks", async (t) => {
    const db = await database(t);
    const people = await threePeople(t, db);
    const { a, b, c, projectId, workspaceId, executorId, actorId } = people;
    const path = `/workspaces/${workspaceId}/inbox`;
    const get = async (view: InboxView = "notifications") =>
        inboxSnapshot.parse(await b.read(`${path}?view=${view}`));
    const flow = await selection(people, "受限的审核事项");
    await db.pool.query(
        "alter table inbox_events alter column seq restart with 9007199254740993",
    );
    const first = startInbox(db.pool);
    const second = startInbox(db.pool);
    try {
        const initial = await eventually(get, (s) => s.unread === 1);
        assert.equal(initial.entries[0].hash, "question-" + flow.questionId);
        assert.ok(BigInt(initial.cursor) > BigInt(Number.MAX_SAFE_INTEGER));
        assert.equal(initial.delivery, undefined);
        assert.equal((await get("questions")).entries[0].id, flow.id);
        const hidden = inboxSnapshot.parse(await c.read(path));
        assert.deepEqual(
            [hidden.cursor, hidden.unread, hidden.entries],
            ["0", 0, []],
        );
        const seq = initial.entries[0].seq!;
        await rejected(await c.post(path + "/read", { seq }), 404, "NOT_FOUND");
        await rejected(
            await c.post(path + "/visits", { itemId: flow.id }),
            404,
            "NOT_FOUND",
        );
        const empty = await b.send(stream(path, initial), {
            signal: AbortSignal.timeout(5000),
        });
        assert.match(empty.headers.get("content-type")!, /^text\/event-stream/);
        await Promise.all([
            b.write(path + "/read", { seq }),
            b.write(path + "/read", { seq }),
        ]);
        assert.match(await empty.text(), /event: invalidate/);
        assert.equal((await get()).unread, 0);
        const old = await db.pool.connect();
        const event = {
            workspaceId,
            actorId,
            command: "item.comment",
            resourceId: flow.id,
        };
        const comment = async (body: string, client: typeof old) => {
            const result = await client.query<{ id: string }>(
                "insert into item_comments(workspace_id,item_id,author_id,body,mentions) values($1,$2,$3,$4,$5) returning id",
                [workspaceId, flow.id, actorId, body, [executorId]],
            );
            const commentId = result.rows[0].id;
            await audit(client, { ...event, details: { commentId } });
            return "comment-" + commentId;
        };
        try {
            await old.query("begin");
            const older = await comment("先写后提交", old);
            const fresh = await db.pool.connect();
            let newer: string;
            try {
                await fresh.query("begin");
                newer = await comment("后写先提交", fresh);
                await fresh.query("commit");
            } finally {
                fresh.release();
            }
            const seen = await eventually(get, (s) => s.unread === 1);
            assert.equal(seen.entries[0].hash, newer);
            await old.query("commit");
            const recovered = await eventually(get, (s) => s.unread === 2);
            assert.ok(BigInt(recovered.cursor) > BigInt(seen.cursor));
            assert.deepEqual(
                (await get("mentions")).entries.map((r) => r.hash),
                [older, newer],
            );
            const reconnect = await b.send(stream(path, seen), {
                signal: AbortSignal.timeout(5000),
            });
            assert.equal(
                await reconnect.text(),
                `: ready\n\nevent: invalidate\ndata: ${JSON.stringify({ epoch: seen.epoch, cursor: recovered.cursor })}\n\n`,
            );
            assert.deepEqual(
                recovered.entries.map((r) => r.unread),
                [true, true, false],
            );
        } finally {
            old.release(true);
        }
        const before = (await db.pool.query("select count(*) from outbox"))
            .rows;
        await b.write(path + "/visits", { documentId: flow.source.documentId });
        await b.write(path + "/visits", { itemId: flow.id });
        await b.write(path + "/visits", { itemId: flow.id });
        assert.deepEqual(
            (await db.pool.query("select count(*) from outbox")).rows,
            before,
        );
        assert.deepEqual(
            (await get("recent")).entries.map((r) => r.id),
            [flow.id, flow.source.documentId],
        );
        assert.deepEqual(
            inboxSnapshot.parse(await a.read(path + "?view=recent")).entries,
            [],
        );
        async function archive(archived: boolean, revision: number) {
            await a.write(flow.path + "/planning", {
                operationId: crypto.randomUUID(),
                revision,
                change: { archived },
            });
        }
        await archive(true, 1);
        assert.deepEqual((await get()).entries, []);
        assert.deepEqual(
            (await get("recent")).entries.map((entry) => entry.id),
            [flow.source.documentId],
        );
        await rejected(
            await b.post(path + "/visits", { itemId: flow.id }),
            404,
            "NOT_FOUND",
        );
        await archive(false, 2);
        await eventually(
            async () => inboxSnapshot.parse(await a.read(path)),
            (state) => state.delivery?.pending === 0,
        );
        const latest = await get();
        const active = await b.send(stream(path, latest), {
            signal: AbortSignal.timeout(5000),
        });
        await a.write(`/projects/${projectId}/access`, {
            userId: executorId,
            grant: false,
        });
        assert.match(await active.text(), /"cursor":"0"/);
        for (const view of [
            "notifications",
            "recent",
            "questions",
            "mentions",
        ] as const) {
            const revoked = await get(view);
            assert.equal(revoked.unread, 0);
            assert.deepEqual(revoked.entries, []);
        }
        await rejected(await b.post(path + "/read", { seq }), 404, "NOT_FOUND");
        await a.write(`/projects/${projectId}/access`, {
            userId: executorId,
            grant: true,
        });
        const restored = await get();
        assert.equal(restored.unread, 2);
        await rejected(
            await b.send(stream(path, { ...restored, epoch: "old" })),
            401,
            "EPOCH_CHANGED",
        );
        await a.write(flow.path + "/transfer-answer", {
            operationId: crypto.randomUUID(),
            revision: (await flow.read()).revision,
            questionId: flow.questionId,
            toId: actorId,
        });
        await eventually(
            async () => inboxSnapshot.parse(await a.read(path)),
            (s) => s.delivery?.pending === 0,
        );
        const current = await get();
        const live = await b.send(stream(path, current), {
            signal: AbortSignal.timeout(5000),
        });
        await a.write(`/workspaces/${workspaceId}/disable`, {
            userId: executorId,
        });
        assert.doesNotMatch(await live.text(), /data:/);
        await rejected(
            await b.send(stream(path, current)),
            401,
            "SIGN_IN_REQUIRED",
        );
        await rejected(await b.send(path), 401, "SIGN_IN_REQUIRED");
    } finally {
        await Promise.all([first(), second()]);
    }
});

test("S05/S19: failed dispatch remains pending and alerts only authorized owners; work views follow current review state", async (t) => {
    const db = await database(t);
    const people = await threePeople(t, db);
    const { a, b, workspaceId } = people;
    const path = `/workspaces/${workspaceId}/inbox`;
    const owner = async (view: InboxView = "notifications") =>
        inboxSnapshot.parse(await a.read(`${path}?view=${view}`));
    const flow = await selection(people, "交付核对");
    await db.pool.query(
        "alter table inbox_events add constraint offline check (false)",
    );
    const stop = startInbox(db.pool);
    try {
        const failure = await eventually(owner, (s) => !!s.delivery?.failedAt);
        assert.equal(failure.delivery?.pending, 1);
        assert.equal(
            inboxSnapshot.parse(await b.read(path)).delivery,
            undefined,
        );
        await db.pool.query("alter table inbox_events drop constraint offline");
        const healthy = await eventually(
            owner,
            (s) => s.delivery?.failedAt === null && s.delivery.pending === 0,
        );
        assert.ok(BigInt(healthy.cursor) > 0n);
        await flow.agree();
        assert.deepEqual(
            inboxSnapshot.parse(await b.read(path + "?view=questions")).entries,
            [],
        );
        assert.equal(
            inboxSnapshot.parse(await b.read(path + "?view=assigned"))
                .entries[0].id,
            flow.id,
        );
        assert.equal((await owner("delegated")).entries[0].id, flow.id);
        await b.write(flow.path + "/follow", {
            operationId: crypto.randomUUID(),
            following: true,
        });
        assert.equal(
            inboxSnapshot.parse(await b.read(path + "?view=followed"))
                .entries[0].id,
            flow.id,
        );
        await flow.send(b, flow.candidate(firstDraft));
        assert.equal((await owner("review")).entries[0].id, flow.id);
        const round = await flow.checkAndSend();
        assert.equal(
            (await owner("acceptance")).entries[0].hash,
            "candidate-" + round.candidateId,
        );
        await flow.send(a, { type: "accept", baseline: baseline(round) });
        assert.deepEqual((await owner("acceptance")).entries, []);
        assert.deepEqual((await owner("delegated")).entries, []);
    } finally {
        await stop();
    }
});

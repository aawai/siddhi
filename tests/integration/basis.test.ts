import assert from "node:assert/strict";
import { test } from "node:test";
import type { DocumentDetail } from "../../shared/documents.ts";
import { database } from "../support/database.ts";
import { rejected, threePeople } from "../support/identity.ts";
import {
    selection,
    firstDraft,
    secondDraft,
    baseline,
    signedDelivery,
} from "../support/delivery.ts";

test("S02: decisions are append-only, ordinary replies never confirm, and source changes require a new approved basis", async (t) => {
    const db = await database(t);
    const people = await threePeople(t, db);
    const { a, b, c, executorId, outsiderId } = people;
    const flow = await selection(people, "适用修订");
    const { questionId, post, send, decision, proposal } = flow;
    const answer = {
        type: "answer" as const,
        questionId,
        body: "先确认是否已提交",
    };
    await rejected(await post(a, answer), 403, "FORBIDDEN");
    await rejected(await post(a, decision()), 422, "INVALID_TRANSITION");
    await rejected(await post(a, proposal()), 422, "INVALID_TRANSITION");
    await send(b, answer);
    await rejected(await post(a, proposal()), 422, "INVALID_TRANSITION");
    await rejected(await post(b, decision()), 403, "FORBIDDEN");
    const first = decision();
    const decided = await send(a, first);
    const followup = await send(b, { ...answer, body: "我补充了重试说明" });
    assert.deepEqual(
        followup.questions[0].decisions,
        decided.questions[0].decisions,
    );
    const stale = await rejected(await post(a, first), 409, "DECISION_STALE");
    assert.equal(
        stale.details.predecessorId,
        decided.questions[0].decisions[0].id,
    );
    await rejected(await post(b, proposal()), 403, "FORBIDDEN");
    await rejected(
        await post(a, { ...proposal(), acceptorId: outsiderId }),
        404,
        "NOT_FOUND",
    );
    await rejected(
        await post(a, { type: "assign", assigneeId: outsiderId }),
        404,
        "NOT_FOUND",
    );
    const draft = await send(a, proposal());
    const agreementId = draft.agreements[0].id;
    const activate = { type: "activate" as const, agreementId };
    await rejected(await post(a, activate), 422, "INVALID_TRANSITION");
    await send(a, { type: "requestConfirmation", agreementId });
    await rejected(await post(b, activate), 403, "FORBIDDEN");
    await send(a, activate);
    const assigned = await send(a, { type: "assign", assigneeId: executorId });
    const v1 = flow.candidate(firstDraft);
    await rejected(await post(a, v1), 403, "FORBIDDEN");
    await rejected(
        await post(b, { ...v1, implementations: [] }),
        422,
        "INVALID_TRANSITION",
    );
    await rejected(
        await post(b, {
            ...v1,
            implementations: [
                { ...v1.implementations[0], decisionId: crypto.randomUUID() },
            ],
        }),
        422,
        "INVALID_TRANSITION",
    );
    await send(b, v1);
    const current = await flow.checkAndSend();
    const accept = { type: "accept" as const, baseline: baseline(current) };
    const docPath = "/documents/" + flow.source.documentId;
    const doc = await a.read<DocumentDetail>(docPath);
    const blockId = crypto.randomUUID(),
        quote = "选中这个替代条款";
    await b.write(docPath, {
        operationId: crypto.randomUUID(),
        title: doc.title,
        base: { revision: doc.revision, digest: doc.digest },
        body: {
            type: "doc",
            content: [
                {
                    type: "paragraph",
                    attrs: { blockId },
                    content: [{ type: "text", text: quote }],
                },
            ],
        },
    });
    await rejected(await post(a, accept), 409, "SIGNATURE_STALE");
    await rejected(await post(a, decision()), 409, "DECISION_STALE");
    const replacement = {
        type: "reselect" as const,
        source: {
            ...flow.source,
            blockId,
            revision: 2,
            quote,
            end: quote.length,
        },
    };
    await rejected(await post(b, replacement), 403, "FORBIDDEN");
    await rejected(
        await post(a, {
            ...replacement,
            source: { ...replacement.source, documentId: crypto.randomUUID() },
        }),
        404,
        "NOT_FOUND",
    );
    const moved = await send(a, replacement);
    assert.equal(moved.sourceStatus, "current");
    assert.deepEqual(moved.sourceHistory, [flow.source]);
    assert.deepEqual(moved.source, replacement.source);
    assert.equal(moved.rounds[0].status, "invalidated");
    assert.deepEqual(moved.rounds[0].signatures, []);
    await rejected(await post(a, proposal()), 422, "INVALID_TRANSITION");
    await rejected(await post(b, flow.review()), 422, "INVALID_TRANSITION");
    // Simulate UUIDs allocated on a database clock that moved backwards.
    await db.pool.query(
        "alter table answers alter column id set default uuidv7(interval '-1 day'); alter table decisions alter column id set default uuidv7(interval '-1 day')",
    );
    const replied = await send(b, { ...answer, body: "补充新选区的处理" });
    assert.equal(replied.questions[0].sourceRevision, 1);
    assert.deepEqual(
        replied.questions[0].answers.map((a) => a.sourceRevision),
        [1, 1, 2],
    );
    const corrected = await send(a, {
        ...decision(),
        body: "先按原操作编号核对",
    });
    const chain = corrected.questions[0].decisions;
    assert.equal(chain[1].predecessorId, chain[0].id);
    assert.equal(chain[1].sourceRevision, 2);
    assert.equal(chain[0].sourceRevision, 1);
    const original = assigned.agreements[0];
    const conditions = original.conditions.map(({ id, body, required }, i) => ({
        id,
        body: i === 1 ? body + "请附两条操作记录。" : body,
        required,
    }));
    await rejected(
        await post(a, {
            ...proposal(),
            conditions: [conditions[0], conditions[0]],
        }),
        422,
        "INVALID_TRANSITION",
    );
    const amended = await send(a, { ...proposal(), conditions });
    assert.deepEqual(amended.agreements[0], original);
    assert.deepEqual(
        amended.agreements[1].conditions.map((c) => c.revision),
        [1, 2, 1],
    );
    await rejected(
        await post(b, flow.candidate(secondDraft)),
        422,
        "INVALID_TRANSITION",
    );
    const a2 = amended.agreements[1].id;
    await send(a, { type: "requestConfirmation", agreementId: a2 });
    const swapped = await send(a, { type: "activate", agreementId: a2 });
    assert.deepEqual(swapped.agreements[0], {
        ...original,
        status: "superseded",
    });
    assert.equal(swapped.candidateId, null);
    assert.equal(swapped.candidates[0].status, "abandoned");
    assert.deepEqual(swapped.candidates[0].implementations, v1.implementations);
    await rejected(
        await post(b, { ...v1, agreementId: a2 }),
        422,
        "INVALID_TRANSITION",
    );
    await send(b, flow.candidate(secondDraft));
    await rejected(
        await post(b, { ...flow.verify(1), conditionRevision: 1 }),
        422,
        "INVALID_TRANSITION",
    );
    await rejected(await post(b, flow.review()), 422, "INVALID_TRANSITION");
    await rejected(
        await post(b, { ...flow.verify(1), conditionRevision: 2147483648 }),
        400,
        "INVALID_INPUT",
    );
    const fresh = await flow.checkAndSend();
    const final = await send(a, { type: "accept", baseline: baseline(fresh) });
    assert.equal(final.acceptedId, fresh.candidateId);
    assert.deepEqual(final.evidence.slice(0, 3), current.evidence);
    await rejected(await c.send(flow.path), 404, "NOT_FOUND");
});

test("S02: new blocking questions, rejection, cancellation and version substitution stop the old round without moving delivery", async (t) => {
    const db = await database(t);
    const people = await threePeople(t, db);
    const { a, b, actorId, executorId } = people;
    const flow = await selection(people, "新疑问");
    await flow.agree();
    await flow.send(b, { type: "start" });
    await rejected(
        await flow.post(b, { type: "start" }),
        422,
        "INVALID_TRANSITION",
    );
    await flow.send(b, flow.candidate(firstDraft));
    for (const index of [0, 1, 2]) await flow.send(b, flow.verify(index));
    await db.pool.query(
        "alter table evidence alter column id set default uuidv7(interval '-1 day')",
    );
    const failed = await flow.send(a, flow.verify(1, "fail"));
    assert.equal(failed.evidence.at(-1)?.verdict, "fail");
    await db.pool.query(
        "alter table evidence alter column id set default uuidv7()",
    );
    await rejected(
        await flow.post(b, flow.review()),
        422,
        "INVALID_TRANSITION",
    );
    await flow.send(a, flow.verify(1));
    const first = await flow.send(b, flow.review());
    const ask = {
        type: "ask" as const,
        body: "有草稿时能否关闭页面？",
        respondentId: actorId,
        blocking: true,
    };
    const asked = await flow.send(b, ask);
    assert.equal(asked.rounds[0].status, "invalidated");
    await rejected(
        await flow.post(b, flow.review()),
        422,
        "INVALID_TRANSITION",
    );
    const abandoned = await flow.send(b, {
        type: "abandon",
        candidateId: first.candidateId!,
    });
    assert.equal(abandoned.candidateId, null);
    assert.equal(abandoned.candidates[0].status, "abandoned");
    await rejected(
        await flow.post(b, {
            type: "abandon",
            candidateId: first.candidateId!,
        }),
        422,
        "INVALID_TRANSITION",
    );
    const signed = await signedDelivery(people);
    const commands = "/items/" + signed.id + "/commands";
    const path = "/items/" + signed.id;
    const command = async (type: string, revision: number) => {
        await a.write(commands, {
            type,
            revision,
            operationId: crypto.randomUUID(),
        });
        return a.read<typeof signed>(path);
    };
    await rejected(
        await a.post(commands, {
            type: "cancel",
            revision: signed.revision,
            operationId: crypto.randomUUID(),
        }),
        422,
        "INVALID_TRANSITION",
    );
    const reopened = await command("reopen", signed.revision);
    const cancelled = await command("cancel", reopened.revision);
    await rejected(
        await b.post(commands, {
            ...ask,
            revision: cancelled.revision,
            operationId: crypto.randomUUID(),
        }),
        422,
        "INVALID_TRANSITION",
    );
    const restored = await command("restore", cancelled.revision);
    assert.equal(restored.status, "working");
    assert.equal(restored.roundId, null);
    assert.equal(restored.acceptedId, signed.acceptedId);
    assert.equal(restored.deliveredId, signed.deliveredId);
    assert.deepEqual(restored.rounds, signed.rounds);
    assert.equal(restored.assigneeId, executorId);
});

test("S02: resuming a cancelled or signed item rechecks the assignment and preserves prior delivery", async (t) => {
    const people = await threePeople(t, await database(t));
    const { a, b, executorId, projectId } = people;
    const access = (grant: boolean) =>
        a.write("/projects/" + projectId + "/access", {
            userId: executorId,
            grant,
        });
    const flow = await selection(people, "恢复须复核");
    const active = await flow.agree();
    await flow.send(b, flow.candidate(firstDraft));
    await flow.checkAndSend();
    const proposed = await flow.send(a, flow.proposal());
    await flow.send(a, {
        type: "requestConfirmation",
        agreementId: proposed.agreements[1].id,
    });
    await flow.send(a, { type: "cancel" });
    const delivered = await signedDelivery(people);
    await access(false);
    const resumed = await flow.send(a, { type: "restore" });
    assert.equal(resumed.status, "working");
    assert.equal(resumed.assigneeId, null);
    assert.equal(resumed.agreementId, null);
    assert.equal(resumed.candidateId, null);
    assert.deepEqual(
        resumed.agreements.map((v) => v.status),
        ["superseded", "superseded"],
    );
    assert.equal(resumed.candidates[0].status, "abandoned");
    assert.equal(resumed.rounds[0].status, "invalidated");
    const path = "/items/" + delivered.id;
    await a.write(path + "/commands", {
        type: "reopen",
        operationId: crypto.randomUUID(),
        revision: delivered.revision,
    });
    const reopened = await a.read<typeof delivered>(path);
    assert.equal(reopened.assigneeId, null);
    assert.equal(reopened.agreementId, null);
    assert.equal(reopened.deliveredId, delivered.deliveredId);
    assert.equal(reopened.acceptedId, delivered.acceptedId);
    assert.deepEqual(reopened.candidates, delivered.candidates);
    assert.deepEqual(reopened.rounds, delivered.rounds);
    await access(true);
    await rejected(
        await flow.post(b, {
            ...flow.candidate(secondDraft),
            agreementId: active.agreementId!,
        }),
        422,
        "INVALID_TRANSITION",
    );
});

test("S02: racing submit and accept cannot transfer a signature to a replacement", async (t) => {
    const people = await threePeople(t, await database(t));
    const { a, b } = people;
    const flow = await selection(people, "替换与签署");
    await flow.agree();
    await flow.send(b, flow.candidate(firstDraft));
    const pending = await flow.checkAndSend();
    const [submit, accept] = await Promise.all([
        flow.post(b, flow.candidate(secondDraft)),
        flow.post(a, { type: "accept", baseline: baseline(pending) }),
    ]);
    assert.deepEqual([submit.status, accept.status].sort(), [200, 409]);
    const result = await flow.read();
    if (accept.ok) {
        assert.equal(result.acceptedId, pending.candidateId);
        assert.equal(result.status, "done");
        assert.equal(result.candidates.length, 1);
    } else {
        await rejected(accept, 409, "SIGNATURE_STALE");
        assert.equal(result.status, "working");
        assert.equal(result.acceptedId, null);
        assert.equal(result.rounds[0].status, "invalidated");
        assert.deepEqual(result.rounds[0].signatures, []);
        assert.equal(result.candidates[1].body, secondDraft);
    }
});

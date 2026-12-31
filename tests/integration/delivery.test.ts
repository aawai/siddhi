import assert from "node:assert/strict";
import { test } from "node:test";
import { database } from "../support/database.ts";
import { rejected, threePeople } from "../support/identity.ts";
import {
    selection,
    firstDraft,
    secondDraft,
    baseline,
    reason,
} from "../support/delivery.ts";

test("S02: AC2 absent or failed is not a return; a signed round admits only its own V2 evidence", async (t) => {
    const db = await database(t);
    const people = await threePeople(t, db);
    const { a, b, c, actorId, executorId, workspaceId } = people;
    const failed = await selection(people, "缺少本地编辑规则");
    const assigned = await failed.agree();
    assert.equal(assigned.assigneeId, executorId);
    assert.equal(assigned.status, "pending");
    assert.deepEqual(assigned.agreements[0].snapshot.decisionIds, [
        assigned.questions[0].decisions[0].id,
    ]);
    assert.equal(assigned.agreements[0].snapshot.sourceRevision, 1);
    await failed.send(b, failed.candidate("先核对原操作。撤权后停止展示。"));
    await failed.send(b, failed.verify(0));
    await failed.send(b, failed.verify(2));
    for (const missing of [true, false]) {
        if (!missing) await failed.send(b, failed.verify(1, "fail"));
        const before = await failed.read();
        await rejected(
            await failed.post(b, failed.review()),
            422,
            "INVALID_TRANSITION",
        );
        const after = await failed.read();
        assert.deepEqual(after, before);
        assert.equal(after.status, "working");
        assert.deepEqual(after.rounds, []);
        assert.equal(after.acceptedId, null);
    }
    const flow = await selection(people, "退回后再验");
    await flow.agree();
    const first = await flow.send(b, flow.candidate(firstDraft));
    const v1 = await flow.checkAndSend();
    const old = baseline(v1);
    const stale = flow.command({ type: "accept", baseline: old });
    await rejected(
        await flow.post(b, { type: "accept", baseline: old }),
        403,
        "FORBIDDEN",
    );
    await rejected(
        await flow.post(a, {
            type: "return",
            baseline: { ...old, evidence: old.evidence.slice(1) },
            reason,
        }),
        409,
        "SIGNATURE_STALE",
    );
    const returned = await flow.send(a, {
        type: "return",
        baseline: old,
        reason,
    });
    assert.deepEqual(returned.evidence, v1.evidence);
    assert.equal(returned.rounds[0].signatures[0].reason, reason);
    await rejected(
        await flow.post(b, flow.review()),
        422,
        "INVALID_TRANSITION",
    );
    await rejected(
        await flow.post(b, flow.candidate(firstDraft)),
        422,
        "INVALID_TRANSITION",
    );
    assert.deepEqual(await flow.read(), returned);
    const next = await flow.send(b, flow.candidate(secondDraft));
    assert.equal(next.candidates[1].parentId, first.candidateId);
    await rejected(
        await flow.post(b, flow.review()),
        422,
        "INVALID_TRANSITION",
    );
    const v2 = await flow.checkAndSend();
    const current = baseline(v2);
    await rejected(
        await a.post(flow.path + "/commands", stale),
        409,
        "SIGNATURE_STALE",
    );
    await rejected(
        await flow.post(a, { type: "accept", baseline: old }),
        409,
        "SIGNATURE_STALE",
    );
    await rejected(
        await flow.post(a, {
            type: "accept",
            baseline: { ...current, evidence: old.evidence },
        }),
        409,
        "SIGNATURE_STALE",
    );
    const sign = flow.command({ type: "accept", baseline: current });
    const result = await a.write(flow.path + "/commands", sign);
    assert.deepEqual(await a.write(flow.path + "/commands", sign), result);
    const final = await flow.read();
    assert.equal(final.acceptedId, v2.candidateId);
    assert.equal(final.deliveredId, v2.candidateId);
    assert.equal(final.publishedId, null);
    assert.equal(final.status, "done");
    assert.deepEqual(
        final.rounds.map((r) => r.status),
        ["returned", "signed"],
    );
    assert.deepEqual(
        final.rounds.map((r) => r.signatures.map((s) => s.signerId)),
        [[actorId], [actorId]],
    );
    assert.deepEqual(final.evidence.slice(0, 3), v1.evidence);
    for (const path of [
        flow.path,
        "/documents/" + flow.source.documentId + "?revision=1",
        "/workspaces/" +
            workspaceId +
            "/receipts/item.accept/" +
            sign.operationId,
    ])
        await rejected(await c.send(path), 404, "NOT_FOUND");
    const records = await db.pool.query(
        "select a.command,a.details from audit a join outbox o on o.audit_id=a.id where a.resource_id=$1 and a.command in ('item.return','item.accept') order by a.id",
        [flow.id],
    );
    assert.deepEqual(
        records.rows.map((row) => [
            row.command,
            row.details.candidateId,
            row.details.roundId,
        ]),
        [
            ["item.return", old.candidateId, old.roundId],
            ["item.accept", current.candidateId, current.roundId],
        ],
    );
});

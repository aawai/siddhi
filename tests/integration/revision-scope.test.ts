import assert from "node:assert/strict";
import { test } from "node:test";
import { delegationReview } from "../../shared/hosted.ts";
import { database } from "../support/database.ts";
import { rejected, threePeople } from "../support/identity.ts";
import { baseline, selection } from "../support/delivery.ts";

const range = { first: 2, last: 2 };
const reason = "只补充第二行的超时说明";
const original = "保留首行\r\n原说明\r\n不得重发";

test("A returned manuscript stays constrained across replacement, abandonment and restoration until an explicit expansion", async (t) => {
    const people = await threePeople(t, await database(t));
    const { a, b, actorId } = people;
    const flow = await selection(people, "退回局部修改");
    const agreementId = (await flow.agree()).agreementId!;
    const old = await flow.send(b, flow.candidate("历史全文"));
    const sources = [
        {
            kind: "link" as const,
            url: "https://example.org/rules",
            version: "1",
        },
    ];
    await flow.send(b, { ...flow.candidate(original), sources });
    const review = await flow.checkAndSend();
    const sendBack = {
        type: "return" as const,
        baseline: baseline(review),
        reason,
        range,
    };
    await rejected(
        await flow.post(a, { ...sendBack, range: { first: 2, last: 4 } }),
        422,
        "INVALID_TRANSITION",
    );
    const returned = await flow.send(a, sendBack);
    const grant = returned.revisionScopes.at(-1)!;
    assert.equal(grant.authorId, actorId);
    assert.equal(grant.sourceId, review.candidateId);
    assert.deepEqual(grant.range, range);
    const proposed = flow.candidate("保留首行\n先查原操作\n不得重发");
    const scoped = { ...proposed, revisionScopeId: grant.id };
    const restore = {
        type: "restoreCandidate" as const,
        agreementId,
        candidateId: old.candidateId!,
    };
    const expand = {
        type: "expandRevision" as const,
        revisionScopeId: grant.id,
        range: { first: 1, last: 2 },
        reason: "也需更新首行",
    };
    await rejected(await flow.post(b, expand), 403, "FORBIDDEN");
    for (const input of [
        proposed,
        restore,
        { ...scoped, body: "替换全文" },
        { ...scoped, body: "覆盖首行\n说明\n不得重发" },
        { ...scoped, body: "保留首行\n说明\n允许重发" },
        { ...scoped, body: "保留首行\n说明\n新行\n不得重发" },
        { ...scoped, sources: [{ ...sources[0], version: "2" }] },
        { ...scoped, body: original },
    ]) {
        await rejected(await flow.post(b, input), 422, "INVALID_TRANSITION");
    }
    assert.deepEqual(await flow.read(), returned);
    const changed = await flow.send(b, scoped);
    const candidate = changed.candidates.at(-1)!;
    assert.equal(candidate.body, "保留首行\r\n先查原操作\r\n不得重发");
    assert.equal(candidate.revisionScopeId, grant.id);
    assert.deepEqual(candidate.sources, sources);
    assert.equal(changed.candidates.at(-2)!.body, original);
    await flow.send(b, { type: "abandon", candidateId: candidate.id });
    await rejected(await flow.post(b, restore), 422, "INVALID_TRANSITION");
    const stale = flow.command(scoped);
    const expanded = await flow.send(a, expand);
    const wider = expanded.revisionScopes.at(-1)!;
    assert.equal(wider.sourceId, grant.sourceId);
    assert.deepEqual(wider.range, expand.range);
    await rejected(
        await b.post(flow.path + "/commands", stale),
        409,
        "ITEM_STALE",
    );
    await rejected(await flow.post(b, scoped), 422, "INVALID_TRANSITION");
    await rejected(
        await flow.post(a, { ...expand, range: null }),
        422,
        "INVALID_TRANSITION",
    );
    await flow.send(b, {
        ...scoped,
        revisionScopeId: wider.id,
        body: "修改首行\n修改说明\n不得重发",
    });
    const next = await flow.checkAndSend();
    const again = await flow.send(a, {
        type: "return",
        baseline: baseline(next),
        reason: "仍需补充",
    });
    const renewed = again.revisionScopes.at(-1)!;
    assert.equal(renewed.sourceId, next.candidateId);
    assert.deepEqual(renewed.range, expand.range);
    await rejected(await flow.post(b, proposed), 422, "INVALID_TRANSITION");
    await flow.send(a, {
        ...expand,
        revisionScopeId: renewed.id,
        range: null,
        reason: "同意重新撰写全文",
    });
    const full = await flow.send(b, restore);
    assert.equal(full.candidates.at(-1)!.body, "历史全文");
});

test("Owner corrections use the accepted immutable source; acceptance releases the restriction", async (t) => {
    const people = await threePeople(t, await database(t));
    const { a, b } = people;
    const flow = await selection(people, "认可后局部纠错");
    await flow.agree();
    await flow.send(b, flow.candidate(original));
    const first = await flow.checkAndSend();
    const accepted = await flow.send(a, {
        type: "accept",
        baseline: baseline(first),
    });
    const correction = { sourceId: accepted.acceptedId!, range, reason };
    await rejected(
        await flow.post(a, {
            type: "reopen",
            correction: { ...correction, sourceId: crypto.randomUUID() },
        }),
        422,
        "INVALID_TRANSITION",
    );
    const opened = await flow.send(a, { type: "reopen", correction });
    const revisionScopeId = opened.revisionScopes.at(-1)!.id;
    const blocked = delegationReview(opened, {
        mode: 4,
        agreementId: opened.agreementId!,
        paths: { allow: ["src/save.ts"], deny: [] },
        hosted: {
            generation: 1,
            maxOutputTokens: 128,
            delivery: "patch",
            readOnly: [],
        },
    });
    assert.ok("problem" in blocked && blocked.problem.includes("局部修订"));
    await flow.send(a, { type: "cancel" });
    await flow.send(a, { type: "restore" });
    await rejected(
        await flow.post(b, flow.candidate("删除首行")),
        422,
        "INVALID_TRANSITION",
    );
    await flow.send(b, {
        ...flow.candidate("保留首行\n更正说明\n不得重发"),
        revisionScopeId,
    });
    const reviewed = await flow.checkAndSend();
    assert.equal(reviewed.deliveredId, accepted.acceptedId);
    await flow.send(a, { type: "accept", baseline: baseline(reviewed) });
    await flow.send(a, { type: "reopen" });
    const unscoped = await flow.send(b, flow.candidate("全新内容"));
    assert.equal(unscoped.candidates.at(-1)!.revisionScopeId, null);
    assert.equal(unscoped.deliveredId, reviewed.candidateId);
});

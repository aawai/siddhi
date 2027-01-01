import assert from "node:assert/strict";
import { test } from "node:test";
import type { Receipt, ItemDetail } from "../../shared/items.ts";
import { database } from "../support/database.ts";
import {
    startApi,
    account,
    rejected,
    threePeople,
} from "../support/identity.ts";

test("S01: quick text result requires an exact baseline, one confirmation and no project", async (t) => {
    const db = await database(t);
    const api = await startApi(db);
    t.after(api.stop);
    const a = api.client();
    await a.write("/setup", account("甲"));
    const { id: workspaceId } = (await a.who()).workspaces[0];
    const data = {
        workspaceId,
        projectId: null,
        title: "把「保仔」改为「保存」",
        operationId: crypto.randomUUID(),
    };
    const receipt = await a.write<Receipt>("/items", data);
    assert.deepEqual(await a.write("/items", data), receipt);
    await rejected(
        await a.post("/items", { ...data, title: "异内容" }),
        409,
        "IDEMPOTENCY_CONFLICT",
    );
    const path = "/items/" + receipt.id;
    const load = () => a.read<ItemDetail>(path);
    let item = await load();
    assert.equal(item.status, "pending");
    assert.equal(item.kind, "quick");
    assert.equal(item.projectId, null);
    const command = (type: string, payload: object = {}) => ({
        type,
        revision: item.revision,
        operationId: crypto.randomUUID(),
        ...payload,
    });
    await rejected(
        await a.post(path + "/commands", command("complete")),
        400,
        "INVALID_INPUT",
    );
    const id = crypto.randomUUID();
    await rejected(
        await a.post(
            path + "/commands",
            command("accept", {
                baseline: {
                    roundId: id,
                    candidateId: id,
                    agreementId: id,
                    evidence: [],
                },
            }),
        ),
        422,
        "INVALID_TRANSITION",
    );
    await rejected(
        await a.post(path + "/commands", command("submit", { body: " " })),
        400,
        "INVALID_INPUT",
    );
    await rejected(
        await a.post(
            path + "/commands",
            command("submit", { body: "附带代码", gitRevisionId: id }),
        ),
        422,
        "INVALID_TRANSITION",
    );
    const submit = command("submit", { body: "已改为「保存」。" });
    await a.write(path + "/commands", submit);
    item = await load();
    assert.equal(item.status, "review");
    assert.equal(item.agreements[0].conditions[0].body, data.title);
    assert.equal(item.candidates[0].body, "已改为「保存」。");
    assert.equal(item.evidence[0].verdict, "pass");
    const {
        candidateId,
        agreementId: quickAgreementId,
        roundId,
        evidence,
    } = item.rounds[0];
    const baseline = {
        candidateId,
        agreementId: quickAgreementId,
        roundId,
        evidence,
    };
    await rejected(
        await a.post(
            path + "/commands",
            command("accept", { baseline: { ...baseline, evidence: [] } }),
        ),
        409,
        "SIGNATURE_STALE",
    );
    const first = command("accept", { baseline }),
        second = command("accept", { baseline });
    const attempts = await Promise.all([
        a.post(path + "/commands", first),
        a.post(path + "/commands", second),
    ]);
    assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 409]);
    const winner = attempts[0].ok ? first : second;
    const final = await load();
    assert.equal(final.status, "done");
    assert.equal(final.acceptedId, candidateId);
    assert.equal(final.deliveredId, candidateId);
    assert.equal(final.publishedId, null);
    assert.equal(final.rounds[0].signatures.length, 1);
    assert.deepEqual(
        await a.write(path + "/commands", winner),
        await attempts.find((r) => r.ok)!.json(),
    );
    assert.equal((await db.pool.query("select from signatures")).rowCount, 1);
    assert.equal((await db.pool.query("select from projects")).rowCount, 0);
    await a.write(path + "/commands", {
        ...command("reopen"),
        revision: final.revision,
    });
    item = await load();
    const correction = "再次确认示例中的‘保存’";
    await a.write(path + "/commands", command("submit", { body: correction }));
    item = await load();
    const {
        roundId: reviewId,
        agreementId: agreement,
        candidateId: revisedId,
        evidence: proofs,
    } = item.rounds[1];
    await a.write(
        path + "/commands",
        command("return", {
            baseline: {
                roundId: reviewId,
                agreementId: agreement,
                candidateId: revisedId,
                evidence: proofs,
            },
            reason: "还需补上检查结果",
        }),
    );
    item = await load();
    await rejected(
        await a.post(
            path + "/commands",
            command("submit", { body: correction }),
        ),
        422,
        "INVALID_TRANSITION",
    );
    assert.deepEqual(await load(), item);
    assert.equal(item.deliveredId, candidateId);
    await a.write(
        path + "/commands",
        command("submit", { body: correction + "，已核对。" }),
    );
    assert.equal((await load()).candidates[2].parentId, revisedId);
    const expanded = await a.write("/items", {
        ...data,
        title: "重查第二处",
        description: "完整描述",
        operationId: crypto.randomUUID(),
    });
    const before = await a.read<ItemDetail>("/items/" + expanded.id);
    await a.write("/items/" + expanded.id + "/commands", {
        type: "expand",
        revision: before.revision,
        operationId: crypto.randomUUID(),
    });
    const after = await a.read<ItemDetail>("/items/" + expanded.id);
    assert.equal(after.id, before.id);
    assert.equal(after.description, "完整描述");
    assert.equal(after.kind, "standard");
    assert.deepEqual(
        after.history.slice(0, before.history.length),
        before.history,
    );
    assert.equal(after.history.at(-1)?.command, "item.expand");
    const expandedPath = "/items/" + after.id;
    async function advance(current: ItemDetail, input: object) {
        await a.write(expandedPath + "/commands", {
            ...input,
            revision: current.revision,
            operationId: crypto.randomUUID(),
        });
        return a.read<ItemDetail>(expandedPath);
    }
    const draft = await advance(after, {
        type: "propose",
        sourceRevision: null,
        assigneeId: after.ownerId,
        acceptorId: after.ownerId,
        scope: after.description,
        exclusions: "",
        preserve: "",
        conditions: [
            { body: after.title, required: true },
            { body: "选做：检查其他页面", required: false },
        ],
    });
    const agreementId = draft.agreements[0].id;
    const requested = await advance(draft, {
        type: "requestConfirmation",
        agreementId,
    });
    const active = await advance(requested, { type: "activate", agreementId });
    const assigned = await advance(active, {
        type: "assign",
        assigneeId: after.ownerId,
    });
    const candidate = await advance(assigned, {
        type: "submit",
        agreementId,
        body: "已核对第二处",
        implementations: [],
    });
    const condition = active.agreements[0].conditions[0];
    const verified = await advance(candidate, {
        type: "verify",
        candidateId: candidate.candidateId,
        conditionId: condition.id,
        conditionRevision: condition.revision,
        verdict: "pass",
        body: "与原描述一致",
    });
    const reviewed = await advance(verified, {
        type: "requestReview",
        candidateId: candidate.candidateId,
    });
    const round = reviewed.rounds[0];
    const signed = await advance(reviewed, {
        type: "accept",
        baseline: {
            agreementId,
            roundId: round.roundId,
            candidateId: round.candidateId,
            evidence: round.evidence,
        },
    });
    assert.equal(signed.id, before.id);
    assert.equal(signed.deliveredId, candidate.candidateId);
    assert.equal(signed.description, before.description);
    assert.equal(signed.evidence.length, 1);
    assert.deepEqual(
        signed.history.slice(0, before.history.length),
        before.history,
    );
});

test("team private drafts do not leak to administrators through lists, detail or operation lookup", async (t) => {
    const { a, b, c, scope, workspaceId } = await threePeople(
        t,
        await database(t),
    );
    const data = {
        ...scope,
        private: true,
        title: "受保护的草稿",
        operationId: crypto.randomUUID(),
    };
    const result = await b.write("/items", data);
    for (const other of [a, c]) {
        await rejected(
            await other.send("/items/" + result.id),
            404,
            "NOT_FOUND",
        );
        assert.deepEqual(
            await other.read("/workspaces/" + workspaceId + "/items"),
            [],
        );
        await rejected(
            await other.send(
                "/workspaces/" +
                    workspaceId +
                    "/receipts/item.create/" +
                    data.operationId,
            ),
            404,
            "NOT_FOUND",
        );
    }
});

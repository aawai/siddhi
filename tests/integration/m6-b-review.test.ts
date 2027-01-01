import assert from "node:assert/strict";
import test from "node:test";
import type { ItemDetail, Receipt } from "../../shared/items.ts";
import { reviewPage, reviewResults } from "../../shared/reviews.ts";
import { conditionReport } from "../../shared/suggestions.ts";
import { database } from "../support/database.ts";
import { threePeople, rejected } from "../support/identity.ts";
import { baseline, selection } from "../support/delivery.ts";

const op = () => crypto.randomUUID();
test("M6-02b | 依赖改版只重验关联条件，旧轮和旧候选不能代签", async (t) => {
    const { a, b, c, actorId, executorId, scope } = await threePeople(
        t,
        await database(t),
    );
    const create = async (title: string) =>
        "/items/" +
        (await a.write("/items", { ...scope, operationId: op(), title })).id;
    const item = await create("修订交付"),
        child = await create("必需子项");
    const read = (path = item) => a.read<ItemDetail>(path);
    const cmd = async (
        path: string,
        type: string,
        data: object = {},
        actor = a,
    ) =>
        actor.write<Receipt>(path + "/commands", {
            operationId: op(),
            revision: (await read(path)).revision,
            type,
            ...data,
        });
    const denied = async (type: string, data: object) =>
        rejected(
            await a.post(item + "/commands", {
                operationId: op(),
                revision: (await read()).revision,
                type,
                ...data,
            }),
            422,
            "INVALID_TRANSITION",
        );
    await cmd(item, "expand");
    const targetId = (await read(child)).id;
    await a.write(item + "/edges", {
        operationId: op(),
        revision: (await read()).revision,
        targetId,
        required: true,
        relation: "child",
    });
    await cmd(item, "propose", {
        sourceRevision: null,
        assigneeId: executorId,
        acceptorId: actorId,
        scope: "核对前后版",
        exclusions: "",
        preserve: "保留正文",
        conditions: ["独立版式", "关联正文"].map((body) => ({
            body,
            required: true,
        })),
    });
    const draft = await read();
    const { id: agreementId, conditions } = draft.agreements[0];
    const policy = {
        operationId: op(),
        revision: draft.revision,
        agreementId,
        exclusions: [{ conditionId: conditions[0].id, targetId }],
    };
    const path = item + "/condition-review";
    await rejected(await c.send(path), 404, "NOT_FOUND");
    await rejected(await b.post(path + "/scope", policy), 403, "FORBIDDEN");
    const saved = await a.write(path + "/scope", policy);
    assert.deepEqual(await a.write(path + "/scope", policy), saved);
    await cmd(item, "requestConfirmation", { agreementId });
    await cmd(item, "activate", { agreementId });
    await cmd(item, "assign", { assigneeId: executorId });
    await cmd(
        item,
        "submit",
        { body: "核对稿", agreementId, implementations: [] },
        b,
    );
    const { candidateId } = await read();
    const verify = (n: number) => ({
        candidateId,
        conditionId: conditions[n].id,
        conditionRevision: conditions[n].revision,
        body: "逐项检查通过",
        verdict: "pass",
    });
    const report = async () => conditionReport.parse(await a.read(path));
    await cmd(item, "verify", verify(0), b);
    await denied("verify", verify(1));
    const finish = async (body: string) => {
        await cmd(child, "submit", { body });
        await cmd(child, "accept", { baseline: baseline(await read(child)) });
    };
    await finish("第一稿");
    const viewed = (await report()).checks[1].dependencyDigest;
    assert.ok(viewed);
    const oldProof = { ...verify(1), dependencyDigest: viewed };
    await cmd(child, "reopen");
    await finish("核验表单打开后更新");
    for (const input of [verify(1), oldProof])
        await rejected(
            await b.post(item + "/commands", {
                type: "verify",
                ...input,
                operationId: op(),
                revision: (await read()).revision,
            }),
            422,
            "DEPENDENCY_STALE",
        );
    assert.equal((await read()).evidence.length, 1);
    await denied("requestReview", { candidateId });
    const current = async () => ({
        ...verify(1),
        dependencyDigest: (await report()).checks[1].dependencyDigest,
    });
    await cmd(item, "verify", await current(), b);
    await cmd(item, "requestReview", { candidateId });
    const first = await read();
    const old = baseline(first);
    await cmd(child, "reopen");
    await finish("新稿");
    assert.deepEqual(
        (await report()).checks.map((row) => row.state),
        ["current", "changed"],
    );
    await rejected(
        await a.post(item + "/commands", {
            type: "accept",
            operationId: op(),
            revision: first.revision,
            baseline: old,
        }),
        409,
        "SIGNATURE_STALE",
    );
    const reopen = {
        operationId: op(),
        revision: first.revision,
        candidateId,
        agreementId,
        roundId: first.roundId,
    };
    const resumed = await a.write(path + "/recheck", reopen);
    assert.deepEqual(await a.write(path + "/recheck", reopen), resumed);
    await denied("requestReview", { candidateId });
    await cmd(item, "verify", await current(), b);
    await cmd(item, "requestReview", { candidateId });
    const second = await read();
    const fresh = baseline(second);
    assert.notEqual(fresh.roundId, old.roundId);
    assert.equal(fresh.evidence[0].id, old.evidence[0].id);
    assert.notEqual(fresh.evidence[1].id, old.evidence[1].id);
    await rejected(
        await a.post(item + "/commands", {
            type: "accept",
            operationId: op(),
            revision: second.revision,
            baseline: old,
        }),
        409,
        "SIGNATURE_STALE",
    );
    await cmd(item, "accept", { baseline: fresh });
    await cmd(item, "reopen");
    await cmd(
        item,
        "submit",
        { body: "又一稿", agreementId, implementations: [] },
        b,
    );
    const next = await read();
    await denied("requestReview", { candidateId: next.candidateId });
    assert.deepEqual(
        (await report()).checks.map((row) => row.state),
        ["missing", "missing"],
    );
});

test("M6-02b | 约定原文变化时旧证据不能显示为仍匹配", async (t) => {
    const people = await threePeople(t, await database(t));
    const { a, b } = people;
    const flow = await selection(people, "原文依赖");
    await flow.agree();
    await flow.send(b, flow.candidate("根据原文核对"));
    await flow.send(b, flow.verify(0));
    const report = async () =>
        conditionReport.parse(await a.read(flow.path + "/condition-review"));
    assert.equal((await report()).checks[0].state, "current");
    const path = "/documents/" + flow.source.documentId;
    const { digest } = await a.read<{ digest: string }>(path);
    const { id: suggestionId } = await b.write(path + "/suggestions", {
        source: flow.source,
        digest,
        replacement: "已修改的要求",
        operationId: op(),
    });
    await a.write(path + "/suggestions/decisions", {
        operationId: op(),
        revision: flow.source.revision,
        digest,
        suggestionId,
        decision: "accept",
    });
    assert.ok(
        (await report()).checks.every(
            (row) => row.state === "basis" && row.dependencyDigest === null,
        ),
    );
});

test("M6-02b | 同批有效、过期、隐藏逐条回执，重放不重复评论", async (t) => {
    const people = await threePeople(t, await database(t));
    const { a, b, workspaceId } = people;
    await selection(people, "复核正文");
    const { basis } = reviewPage.parse(
        await b.read("/workspaces/" + workspaceId + "/reviews"),
    ).rows[0];
    const valid = {
        operationId: op(),
        basis,
        action: "comment",
        body: "请按本版核对",
    };
    const hidden = await a.write("/items", {
        workspaceId,
        projectId: null,
        private: true,
        title: "密件",
        operationId: op(),
    });
    const entries = [
        valid,
        {
            ...valid,
            operationId: op(),
            basis: { ...basis, digest: "0".repeat(64) },
        },
        { ...valid, operationId: op(), basis: { ...basis, itemId: hidden.id } },
    ];
    const batch = async () =>
        reviewResults.parse(await b.write("/reviews/batch", { entries }))
            .results;
    const results = await batch();
    assert.deepEqual(
        results.map((r) => (r.ok ? "ok" : r.code)),
        ["ok", "ITEM_STALE", "NOT_FOUND"],
    );
    assert.deepEqual(await batch(), results);
    assert.equal(JSON.stringify(results).includes("密件"), false);
    assert.equal(
        (await b.read<ItemDetail>("/items/" + basis.itemId)).revision,
        basis.revision + 1,
    );
});

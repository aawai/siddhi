import assert from "node:assert/strict";
import test from "node:test";
import type { DocumentDetail } from "../../shared/documents.ts";
import type { ItemDetail, Receipt } from "../../shared/items.ts";
import { impactReport } from "../../shared/clauses.ts";
import { conditionReport } from "../../shared/suggestions.ts";
import { database } from "../support/database.ts";
import { baseline } from "../support/delivery.ts";
import { rejected, threePeople } from "../support/identity.ts";

const op = () => crypto.randomUUID();
test("S03/S04 · 多对多依据精确到条件，签署、依赖与受限来源各自重验", async (t) => {
    const db = await database(t);
    const {
        a,
        b,
        c,
        actorId,
        executorId,
        owner,
        editor,
        scope,
        workspaceId,
        projectId,
    } = await threePeople(t, db);
    const headers = (actor: typeof a) => ({
        "X-Expected-User-Id": actor === a ? actorId : executorId,
        "X-Expected-Epoch": (actor === a ? owner : editor).epoch!,
    });
    const text = "保留草稿并显示冲突";
    const blocks = [op(), op()];
    const body = (second: string, bold = false) => ({
        type: "doc",
        content: ["只核对原操作", second].map((value, i) => ({
            type: "paragraph",
            attrs: { blockId: blocks[i] },
            content: [
                {
                    type: "text",
                    text: value,
                    ...(bold ? { marks: [{ type: "strong" }] } : {}),
                },
            ],
        })),
    });
    const title = "私有项目保存规范";
    const doc = await b.write<Receipt>("/documents", {
        ...scope,
        title,
        body: body(text),
        operationId: op(),
    });
    async function save(second: string, bold = false) {
        const path = "/documents/" + doc.id;
        const { revision, digest } = await b.read<DocumentDetail>(path);
        return b.write<Receipt>(path, {
            base: { revision, digest },
            body: body(second, bold),
            title,
            operationId: op(),
        });
    }
    async function create(name: string) {
        const item = await a.write<Receipt>("/items", {
            workspaceId,
            projectId: null,
            title: name,
            operationId: op(),
        });
        const path = "/items/" + item.id;
        const read = () => a.read<ItemDetail>(path);
        const impact = async () =>
            impactReport.parse(await a.read(path + "/clauses/impact"));
        async function command(
            actor: typeof a,
            type: string,
            data: object = {},
        ) {
            return actor.write<Receipt>(path + "/commands", {
                type,
                ...data,
                revision: (await read()).revision,
                operationId: op(),
            });
        }
        await command(a, "expand");
        async function prepare(ids: string[][]) {
            await command(a, "propose", {
                sourceRevision: null,
                assigneeId: executorId,
                acceptorId: actorId,
                scope: "核对保存",
                exclusions: "",
                preserve: "",
                conditions: ids.map((clauseIds, i) => ({
                    body: `检查条件 ${i + 1}`,
                    required: true,
                    clauseIds,
                })),
            });
            const agreement = (await read()).agreements.at(-1)!;
            const agreementId = agreement.id;
            await command(a, "requestConfirmation", { agreementId });
            await command(a, "activate", { agreementId });
            await command(a, "assign", { assigneeId: executorId });
            await command(b, "submit", {
                agreementId,
                body: "已检查保存",
                implementations: [],
            });
            const { candidateId } = await read();
            const { checks } = conditionReport.parse(
                await b.read(path + "/condition-review"),
            );
            for (const [i, condition] of agreement.conditions.entries())
                await command(b, "verify", {
                    candidateId,
                    dependencyDigest: checks[i].dependencyDigest ?? undefined,
                    conditionId: condition.id,
                    conditionRevision: condition.revision,
                    verdict: "pass",
                    body: "通过：" + condition.body,
                });
            await command(b, "requestReview", { candidateId });
            return read();
        }
        return { id: item.id, path, read, impact, command, prepare };
    }
    const first = await create("保留草稿"),
        second = await create("客户端流程"),
        free = await create("独立分支"),
        parent = await create("上线前检查");
    const source = {
        documentId: doc.id,
        revision: 1,
        itemRevision: (await first.read()).revision,
        blockId: blocks[0],
        operationId: op(),
    };
    const path = first.path + "/clauses";
    const post = (actor: typeof a, url: string, data: object) =>
        actor.post(url, data, headers(actor));
    await rejected(await post(b, path, source), 403, "FORBIDDEN");
    await rejected(
        await post(a, path, { ...source, deciderId: executorId }),
        400,
        "INVALID_INPUT",
    );
    const one = await a.json<Receipt>(await post(a, path, source));
    assert.deepEqual(await a.json(await post(a, path, source)), one);
    await rejected(
        await post(a, path, { ...source, blockId: blocks[1] }),
        409,
        "IDEMPOTENCY_CONFLICT",
    );
    const two = await a.json<Receipt>(
        await post(a, path, {
            ...source,
            blockId: blocks[1],
            operationId: op(),
        }),
    );
    const round = await first.prepare([[one.id], [one.id, two.id]]);
    await first.command(a, "accept", { baseline: baseline(round) });
    const signed = await first.read();
    await a.write(parent.path + "/edges", {
        operationId: op(),
        revision: (await parent.read()).revision,
        targetId: first.id,
        relation: "requires",
        required: true,
    });
    const parentRound = await parent.prepare([[one.id]]);
    const other = await second.prepare([[two.id]]);
    const independent = await free.prepare([[one.id]]);
    assert.deepEqual(await c.read(path), []);
    assert.deepEqual(await c.read(path + "/impact"), {
        links: [],
        restricted: true,
    });
    const hidden = JSON.stringify(await c.read(first.path));
    for (const secret of [one.id, two.id, title, doc.id, text])
        assert.ok(!hidden.includes(secret));
    await save(text, true);
    assert.ok((await first.impact()).links.every((l) => l.state === "format"));
    await save(text + "。");
    const changed = (await first.impact()).links.find(
        (l) => l.clauseId === two.id,
    )!;
    assert.equal(changed.state, "review");
    assert.deepEqual(
        changed.evidenceIds,
        signed.evidence
            .filter((e) => e.conditionId === changed.conditionId)
            .map((e) => e.id),
    );
    assert.deepEqual(changed.roundIds, [signed.roundId]);
    assert.deepEqual(
        changed.shared.map((i) => i.id),
        [second.id],
    );
    assert.deepEqual(
        changed.downstream.map((i) => i.id),
        [parent.id],
    );
    const parentAccept = {
        type: "accept",
        operationId: op(),
        revision: parentRound.revision,
        baseline: baseline(parentRound),
    };
    await rejected(
        await a.post(parent.path + "/commands", parentAccept),
        422,
        "INVALID_TRANSITION",
    );
    const accept = {
        type: "accept",
        operationId: op(),
        revision: other.revision,
        baseline: baseline(other),
    };
    await rejected(
        await a.post(second.path + "/commands", accept),
        409,
        "SIGNATURE_STALE",
    );
    await free.command(a, "accept", { baseline: baseline(independent) });
    const application = {
        operationId: op(),
        itemId: first.id,
        agreementId: changed.agreementId,
        conditionId: changed.conditionId,
        clauseId: two.id,
        oldRevision: 1,
        newRevision: 3,
        reason: "仅补充句号",
    };
    const request = path + "/requests",
        decision = path + "/decisions";
    await rejected(await post(a, request, application), 403, "FORBIDDEN");
    await b.json(await post(b, request, application));
    const pending = async () =>
        (await first.impact()).links.find((l) => l.clauseId === two.id)!
            .requestId;
    const confirm = {
        requestId: await pending(),
        operationId: op(),
        approved: true,
        reason: "已比对条件与验证规则",
    };
    await rejected(await post(b, decision, confirm), 403, "FORBIDDEN");
    await save(" " + text + "。");
    await rejected(await post(a, decision, confirm), 409, "CLAUSE_STALE");
    await b.json(
        await post(b, request, {
            ...application,
            newRevision: 4,
            operationId: op(),
        }),
    );
    await a.json(
        await post(a, decision, {
            ...confirm,
            requestId: await pending(),
            operationId: op(),
        }),
    );
    const approved = (await first.impact()).links.find(
        (l) => l.clauseId === two.id,
    )!;
    assert.equal(approved.state, "approved");
    assert.equal(approved.assessments.at(-1)?.decisionReason, confirm.reason);
    assert.equal((await second.impact()).links[0].state, "review");
    await a.write(parent.path + "/commands", parentAccept);
    const parentSigned = await parent.read();
    for (const change of [
        "直接覆盖本地编辑",
        text + "，超时 10 秒",
        text + "，仅适用于桌面",
        text + "，无需验证",
    ]) {
        const next = await save(change);
        const links = (await first.impact()).links;
        assert.equal(links.find((l) => l.clauseId === two.id)?.state, "revise");
        assert.equal(
            links.find((l) => l.clauseId === two.id)?.downstream[0].acceptedId,
            parentSigned.acceptedId,
        );
        assert.ok(
            links
                .filter((l) => l.clauseId === one.id)
                .every((l) => l.state === "format"),
        );
        await rejected(
            await post(b, request, {
                ...application,
                newRevision: next.revision,
                operationId: op(),
            }),
            422,
            "INVALID_TRANSITION",
        );
    }
    const base = await b.read<DocumentDetail>("/documents/" + doc.id);
    const linkBody = body(text);
    await b.write("/documents/" + doc.id, {
        operationId: op(),
        title,
        base: { revision: base.revision, digest: base.digest },
        body: {
            type: "doc",
            content: [
                linkBody.content[0],
                {
                    ...linkBody.content[1],
                    content: [
                        {
                            type: "text",
                            text,
                            marks: [
                                {
                                    type: "link",
                                    attrs: { href: "https://example.org/rule" },
                                },
                            ],
                        },
                    ],
                },
            ],
        },
    });
    assert.equal(
        (await first.impact()).links.find((l) => l.clauseId === two.id)?.state,
        "revise",
    );
    const linked = await b.read<DocumentDetail>("/documents/" + doc.id);
    await b.write("/documents/" + doc.id, {
        operationId: op(),
        title,
        base: { revision: linked.revision, digest: linked.digest },
        body: { type: "doc", content: [linked.body.content[0]] },
    });
    assert.equal(
        (await first.impact()).links.find((l) => l.clauseId === two.id)?.state,
        "removed",
    );
    const latest = await first.read();
    assert.deepEqual(latest.rounds, signed.rounds);
    assert.equal(latest.deliveredId, signed.deliveredId);
    assert.equal(latest.acceptedId, signed.acceptedId);
    await db.pool.query("update items set archived_at=now() where id=$1", [
        parent.id,
    ]);
    const visible = JSON.stringify(await first.impact());
    assert.ok(!visible.includes(parent.id));
    assert.ok(!visible.includes(parentSigned.acceptedId!));
    await a.write(`/projects/${projectId}/access`, {
        userId: executorId,
        grant: false,
    });
    assert.deepEqual(await b.read(path + "/impact"), {
        links: [],
        restricted: true,
    });
    await rejected(await post(b, request, application), 404, "NOT_FOUND");
});

import assert from "node:assert/strict";
import { test } from "node:test";
import type { DocumentDetail } from "../../shared/documents.ts";
import { database } from "../support/database.ts";
import { threePeople, rejected } from "../support/identity.ts";
import {
    selection,
    firstDraft,
    secondDraft,
    reason,
    baseline,
} from "../support/delivery.ts";

test("S03 · 冻结独立会签人，拒绝代签和重复；退回、撤权和重派不继承签署", async (t) => {
    const people = await threePeople(t, await database(t));
    const { a, b, c, projectId, executorId, outsiderId, actorId } = people;
    const flow = await selection(people, "规则会签");
    await flow.agree();
    const access = (grant: boolean) =>
        a.write(`/projects/${projectId}/access`, { userId: outsiderId, grant });
    const proposal = {
        ...flow.proposal(),
        independent: true,
        signerIds: [outsiderId],
    };
    await rejected(await flow.post(a, proposal), 404, "NOT_FOUND");
    await access(true);
    await rejected(
        await flow.post(a, { ...proposal, signerIds: [executorId] }),
        422,
        "INVALID_TRANSITION",
    );
    await rejected(
        await flow.post(a, {
            ...proposal,
            signerIds: [outsiderId, outsiderId],
        }),
        422,
        "INVALID_TRANSITION",
    );
    const draft = await flow.send(a, {
        ...proposal,
        signerIds: [actorId, outsiderId],
    });
    const agreementId = draft.agreements.at(-1)!.id;
    assert.deepEqual(draft.agreements.at(-1)!.snapshot.signerIds, [outsiderId]);
    await flow.send(a, { type: "requestConfirmation", agreementId });
    await flow.send(a, { type: "activate", agreementId });
    await flow.send(b, flow.candidate(firstDraft));
    const round = await flow.checkAndSend();
    const request = { type: "accept" as const, baseline: baseline(round) };
    await rejected(await flow.post(b, request), 403, "FORBIDDEN");
    const first = await flow.send(a, request);
    assert.equal(first.status, "review");
    assert.equal(first.acceptedId, null);
    assert.equal(first.deliveredId, null);
    await rejected(await flow.post(a, request), 422, "INVALID_TRANSITION");
    const returned = await flow.send(c, {
        type: "return",
        baseline: request.baseline,
        reason,
    });
    assert.equal(returned.status, "working");
    assert.equal(returned.roundId, null);
    assert.deepEqual(
        returned.rounds[0].signatures.map((s) => s.verdict),
        ["accepted", "returned"],
    );
    await flow.send(b, flow.candidate(secondDraft));
    const next = await flow.checkAndSend();
    await rejected(await flow.post(c, request), 409, "SIGNATURE_STALE");
    const accept = { type: "accept" as const, baseline: baseline(next) };
    const partial = await flow.send(c, accept);
    assert.equal(partial.status, "review");
    await access(false);
    await rejected(await flow.post(a, accept), 404, "NOT_FOUND");
    assert.deepEqual(await flow.read(), partial);
    const revised = await flow.send(a, { ...proposal, signerIds: [] });
    assert.equal(revised.rounds[1].status, "invalidated");
    assert.equal(revised.rounds[1].signatures[0].signerId, outsiderId);
    const replacement = revised.agreements.at(-1)!.id;
    await flow.send(a, {
        type: "requestConfirmation",
        agreementId: replacement,
    });
    await flow.send(a, { type: "activate", agreementId: replacement });
    await flow.send(b, flow.candidate(secondDraft));
    await rejected(
        await flow.post(b, flow.review()),
        422,
        "INVALID_TRANSITION",
    );
    const ready = await flow.checkAndSend();
    const done = await flow.send(a, {
        type: "accept",
        baseline: baseline(ready),
    });
    assert.equal(done.deliveredId, ready.candidateId);
    assert.equal(done.rounds[2].status, "signed");
    assert.deepEqual(done.agreements[1].snapshot, draft.agreements[1].snapshot);
});

test("S03 · 跨项目条款撤权后，已签会签人不能再为本轮提供有效签署", async (t) => {
    const people = await threePeople(t, await database(t));
    const { a, b, c, workspaceId, projectId, outsiderId } = people;
    const access = (grant: boolean) =>
        a.write(`/projects/${projectId}/access`, { userId: outsiderId, grant });
    await access(true);
    const { source } = await selection(people, "私有条款来源");
    const shared = await a.write(`/workspaces/${workspaceId}/projects`, {
        name: "协作项目",
        private: false,
    });
    const flow = await selection(
        { ...people, scope: { ...people.scope, projectId: shared.id } },
        "跨项目会签",
    );
    const active = await flow.agree();
    const clause = await a.write(flow.path + "/clauses", {
        operationId: crypto.randomUUID(),
        itemRevision: active.revision,
        documentId: source.documentId,
        blockId: source.blockId,
        revision: source.revision,
    });
    const proposal = flow.proposal();
    const draft = await flow.send(a, {
        ...proposal,
        signerIds: [outsiderId],
        conditions: proposal.conditions.map((condition) => ({
            ...condition,
            clauseIds: [clause.id],
        })),
    });
    const agreementId = draft.agreements.at(-1)!.id;
    await flow.send(a, { type: "requestConfirmation", agreementId });
    await flow.send(a, { type: "activate", agreementId });
    await flow.send(b, flow.candidate(firstDraft));
    const round = await flow.checkAndSend();
    const accept = { type: "accept" as const, baseline: baseline(round) };
    const partial = await flow.send(c, accept);
    await access(false);
    assert.equal((await flow.read(c)).status, "review");
    await rejected(await flow.post(a, accept), 409, "SIGNATURE_STALE");
    assert.deepEqual((await flow.read()).rounds, partial.rounds);
    assert.equal((await flow.read()).deliveredId, null);
    await access(true);
    const done = await flow.send(a, accept);
    assert.equal(done.deliveredId, round.candidateId);
});

test("S04 · 固定同范围修订和完成文件，伪摘要、参考链接与同内容重传不能冒充改稿", async (t) => {
    const people = await threePeople(t, await database(t));
    const { a, b, scope, api } = people;
    const flow = await selection(people, "候选材料");
    await flow.agree();
    const original = await a.read<DocumentDetail>(
        "/documents/" + flow.source.documentId,
    );
    const source = {
        kind: "document" as const,
        documentId: original.id,
        revision: original.revision,
        digest: original.digest,
    };
    const doc = await a.write("/documents", {
        ...scope,
        private: true,
        operationId: crypto.randomUUID(),
        title: "私人材料",
        body: original.body,
    });
    const other = await a.write("/items", {
        ...scope,
        title: "另一事项",
        operationId: crypto.randomUUID(),
    });
    async function attachment(itemId: string, byte: number, complete = true) {
        const { id } = await b.write("/attachments", {
            itemId,
            name: "报告.dat",
            bytes: 1,
            mime: "application/octet-stream",
            operationId: crypto.randomUUID(),
        });
        if (complete) {
            const path = "/attachments/" + id;
            const chunk = await b.send(path + "/chunks?offset=0", {
                method: "POST",
                headers: {
                    Origin: api.origin,
                    "Content-Type": "application/octet-stream",
                },
                body: Uint8Array.of(byte),
            });
            assert.ok(chunk.ok);
            await b.write(path + "/complete");
        }
        return id;
    }
    const candidate = flow.candidate(firstDraft);
    for (const id of [
        await attachment(other.id, 1),
        await attachment(flow.id, 1, false),
    ])
        await rejected(
            await flow.post(b, { ...candidate, attachmentIds: [id] }),
            404,
            "NOT_FOUND",
        );
    await rejected(
        await flow.post(b, {
            ...candidate,
            sources: [{ ...source, documentId: doc.id }],
        }),
        404,
        "NOT_FOUND",
    );
    await rejected(
        await flow.post(b, {
            ...candidate,
            sources: [{ ...source, digest: "0".repeat(64) }],
        }),
        422,
        "INVALID_TRANSITION",
    );
    const link = {
        kind: "link" as const,
        url: "https://example.invalid/doc",
        version: "v1",
    };
    const attachmentId = await attachment(flow.id, 1);
    const first = await flow.send(b, {
        ...candidate,
        attachmentIds: [attachmentId],
        sources: [source, link],
    });
    assert.deepEqual(first.candidates[0].sources, [source, link]);
    assert.deepEqual(first.candidates[0].attachmentIds, [attachmentId]);
    const round = await flow.checkAndSend();
    const returned = await flow.send(a, {
        type: "return",
        baseline: baseline(round),
        reason,
    });
    const copy = await attachment(flow.id, 1);
    await rejected(
        await flow.post(b, {
            ...candidate,
            attachmentIds: [copy],
            sources: [
                link,
                source,
                {
                    kind: "link",
                    url: "https://example.invalid/reference",
                    version: "",
                },
            ],
        }),
        422,
        "INVALID_TRANSITION",
    );
    const next = await flow.send(b, {
        ...candidate,
        sources: [source, link],
        attachmentIds: [await attachment(flow.id, 2)],
    });
    assert.notEqual(next.candidates[0].digest, next.candidates[1].digest);
    assert.deepEqual(next.candidates[0], returned.candidates[0]);
    await rejected(
        await flow.post(b, flow.review()),
        422,
        "INVALID_TRANSITION",
    );
});

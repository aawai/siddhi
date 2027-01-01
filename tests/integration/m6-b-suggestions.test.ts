import assert from "node:assert/strict";
import test from "node:test";
import type { DocumentDetail } from "../../shared/documents.ts";
import type { Receipt } from "../../shared/items.ts";
import { suggestionPage } from "../../shared/suggestions.ts";
import { database } from "../support/database.ts";
import { threePeople, rejected } from "../support/identity.ts";

const op = () => crypto.randomUUID();
test("M6-02b | 同段错开、重叠、重放和撤权，只有文档负责人能裁决", async (t) => {
    const db = await database(t);
    const { a, b, c, scope, actorId, executorId, projectId } =
        await threePeople(t, db);
    const blockId = op();
    const original = "原稿：保留草稿，显示冲突，保留草稿";
    const body = {
        type: "doc",
        content: [
            {
                type: "paragraph",
                attrs: { blockId },
                content: [
                    {
                        type: "text",
                        text: original,
                        marks: [{ type: "strong" }],
                    },
                ],
            },
        ],
    };
    const { id } = await a.write("/documents", {
        ...scope,
        title: "保存规则",
        body,
        operationId: op(),
    });
    const path = "/documents/" + id;
    const list = path + "/suggestions";
    const read = () => a.read<DocumentDetail>(path);
    const { revision, digest } = await read();
    const suggest = (
        quote: string,
        replacement: string,
        start = original.indexOf(quote),
    ) => ({
        operationId: op(),
        source: {
            documentId: id,
            revision,
            blockId,
            quote,
            start,
            end: start + quote.length,
        },
        digest,
        replacement,
    });
    const first = suggest("原稿", "编辑器的修订稿");
    const next = suggest(
        "保留草稿",
        "恢复草稿",
        original.lastIndexOf("保留草稿"),
    );
    await rejected(
        await b.post(list, { ...first, digest: "0".repeat(64) }),
        409,
        "DOCUMENT_STALE",
    );
    await rejected(
        await b.post(list, {
            ...first,
            source: { ...first.source, quote: "它处" },
        }),
        422,
        "INVALID_TRANSITION",
    );
    const one = await b.write(list, first);
    const two = await b.write(list, next);
    const overlap = await b.write(list, suggest("原稿：", "正文："));
    const no = await b.write(list, suggest("冲突", "合并"));
    await rejected(await c.send(list), 404, "NOT_FOUND");
    const decide = (row: { id: string }, decision = "accept") => ({
        operationId: op(),
        suggestionId: row.id,
        revision,
        digest,
        decision,
    });
    const command = list + "/decisions";
    const accept = decide(one);
    await rejected(await b.post(command, accept), 403, "FORBIDDEN");
    const result = await Promise.all([
        a.write<Receipt>(command, accept),
        a.write<Receipt>(command, accept),
    ]);
    assert.deepEqual(result[0], result[1]);
    assert.deepEqual(result[0], {
        id: one.id,
        operationId: accept.operationId,
        revision: 2,
    });
    assert.deepEqual(await b.write(list, first), one);
    const page = suggestionPage.parse(await b.read(list));
    assert.equal(page.canDecide, false);
    assert.deepEqual(
        new Set(page.rows.map((x) => x.id)),
        new Set([two.id, overlap.id, no.id]),
    );
    assert.ok(
        page.rows.every(
            (x) =>
                x.decision === null &&
                x.decidedBy === null &&
                x.decidedRevision === null &&
                x.authorId === executorId,
        ),
    );
    assert.deepEqual(
        page.rows.find((x) => x.id === two.id)?.source,
        next.source,
    );
    const history = async () =>
        suggestionPage.parse(await b.read(list + "?view=closed")).rows;
    const closed = await history();
    assert.equal(closed.length, 1);
    const { createdAt, ...record } = closed[0];
    assert.ok(Number.isFinite(Date.parse(createdAt)));
    assert.deepEqual(record, {
        id: one.id,
        source: first.source,
        digest,
        replacement: first.replacement,
        authorId: executorId,
        decision: "accept",
        decidedBy: actorId,
        decidedRevision: 2,
    });
    await rejected(
        await a.post(command, decide(overlap)),
        409,
        "SUGGESTION_CONFLICT",
    );
    await rejected(
        await a.post(command, { ...accept, decision: "reject" }),
        409,
        "IDEMPOTENCY_CONFLICT",
    );
    const reject = decide(no, "reject");
    const acceptNext = decide(two);
    assert.deepEqual(await a.write(command, reject), {
        id: no.id,
        revision: 2,
        operationId: reject.operationId,
    });
    assert.equal((await read()).revision, 2);
    assert.deepEqual(await a.write(command, acceptNext), {
        id: two.id,
        revision: 3,
        operationId: acceptNext.operationId,
    });
    assert.deepEqual(
        new Set(
            (await history()).map((x) => [
                x.id,
                x.decision,
                x.decidedRevision,
                x.authorId,
                x.decidedBy,
            ]),
        ),
        new Set([
            [no.id, "reject", 2, executorId, actorId],
            [two.id, "accept", 3, executorId, actorId],
            [one.id, "accept", 2, executorId, actorId],
        ]),
    );
    const remaining = suggestionPage.parse(await a.read(list));
    assert.equal(remaining.canDecide, true);
    assert.deepEqual(
        remaining.rows.map((x) => [x.id, x.decision]),
        [[overlap.id, null]],
    );
    const updated = await read();
    assert.equal(updated.revision, 3);
    assert.deepEqual(updated.body.content[0].content, [
        {
            type: "text",
            text: "编辑器的修订稿：保留草稿，显示冲突，恢复草稿",
            marks: [{ type: "strong" }],
        },
    ]);
    await a.write("/projects/" + projectId + "/access", {
        userId: executorId,
        grant: false,
    });
    await rejected(await b.send(list), 404, "NOT_FOUND");
    await rejected(await b.send(list + "?view=closed"), 404, "NOT_FOUND");
    await rejected(await b.post(list, first), 404, "NOT_FOUND");
    await rejected(await b.post(command, accept), 404, "NOT_FOUND");
});

test("M6-02b | 普通保存移位可证时采纳，改回原文不恢复旧资格", async (t) => {
    const { a, scope } = await threePeople(t, await database(t));
    const blockId = op();
    const body = (text: string) => ({
        type: "doc",
        content: [
            {
                type: "paragraph",
                attrs: { blockId },
                content: [{ type: "text", text }],
            },
        ],
    });
    const title = "版本依据";
    const { id } = await a.write("/documents", {
        ...scope,
        title,
        body: body("甲乙丙丁"),
        operationId: op(),
    });
    const path = "/documents/" + id;
    const read = () => a.read<DocumentDetail>(path);
    const save = async (text: string) => {
        const { revision, digest } = await read();
        await a.write(path, {
            operationId: op(),
            base: { revision, digest },
            title,
            body: body(text),
        });
    };
    const { revision, digest } = await read();
    const propose = async (quote: string, start: number) => {
        const s = await a.write(path + "/suggestions", {
            source: {
                documentId: id,
                revision,
                blockId,
                quote,
                start,
                end: start + 1,
            },
            replacement: "改",
            digest,
            operationId: op(),
        });
        return {
            operationId: op(),
            suggestionId: s.id,
            decision: "accept",
            revision,
            digest,
        };
    };
    const changed = await propose("乙", 1),
        intact = await propose("丁", 3);
    await save("序甲乙丙丁");
    await save("序甲新丙丁");
    await save("序甲乙丙丁");
    const apply = path + "/suggestions/decisions";
    await rejected(await a.post(apply, changed), 409, "SUGGESTION_CONFLICT");
    await a.write(apply, intact);
    assert.deepEqual((await read()).body, body("序甲乙丙改"));
});

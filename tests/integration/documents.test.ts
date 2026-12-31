import assert from "node:assert/strict";
import { test } from "node:test";
import type { DocumentDetail } from "../../shared/documents.ts";
import type { ItemDetail, Receipt } from "../../shared/items.ts";
import { database } from "../support/database.ts";
import { threePeople, rejected } from "../support/identity.ts";

const paragraph = (text: string, blockId = crypto.randomUUID()) => ({
    type: "paragraph",
    attrs: { blockId },
    content: [{ type: "text", text }],
});
const doc = (...content: ReturnType<typeof paragraph>[]) => ({
    type: "doc",
    content,
});
test("S02/S06: document retry, competing edits, stable selection, duplicates and grant revocation", async (t) => {
    const db = await database(t);
    const { a, b, c, workspaceId, projectId, executorId, scope } =
        await threePeople(t, db);
    const quote = "保存超时后如何处理";
    const selected = paragraph(quote),
        copy = paragraph(quote),
        intro = paragraph("说明");
    const data = {
        ...scope,
        operationId: crypto.randomUUID(),
        title: "保存处理规范",
        body: doc(selected, copy),
    };
    const result = await b.write<Receipt>("/documents", data);
    const lookup =
        "/workspaces/" +
        workspaceId +
        "/receipts/document.create/" +
        data.operationId;
    assert.deepEqual(await b.read(lookup), result);
    assert.deepEqual(await b.write("/documents", data), result);
    assert.equal((await db.pool.query("select from documents")).rowCount, 1);
    const path = "/documents/" + result.id;
    const original = await a.read<DocumentDetail>(path);
    assert.deepEqual(original.body, data.body);
    const source = {
        documentId: result.id,
        revision: 1,
        blockId: selected.attrs.blockId,
        start: 0,
        end: quote.length,
        quote,
    };
    const create = {
        ...scope,
        title: "明确保存策略",
        source,
        question: { body: quote, respondentId: executorId, blocking: true },
        operationId: crypto.randomUUID(),
    };
    const item = await a.write("/items", create);
    const detail = () => a.read<ItemDetail>("/items/" + item.id);
    const first = await detail();
    assert.equal(first.sourceStatus, "current");
    assert.deepEqual(first.source, source);
    assert.equal(first.questions[0].respondentId, executorId);
    const save = {
        base: { revision: 1, digest: original.digest },
        title: data.title,
        body: doc(intro, selected, copy),
        operationId: crypto.randomUUID(),
    };
    const competing = await Promise.all([
        a.post(path, save),
        b.post(path, { ...save, operationId: crypto.randomUUID() }),
    ]);
    assert.equal(competing.filter((r) => r.ok).length, 1);
    const stale = await rejected(
        competing.find((r) => !r.ok)!,
        409,
        "DOCUMENT_STALE",
    );
    assert.equal((stale.details as { revision: number }).revision, 2);
    const moved = await detail();
    assert.equal(moved.sourceStatus, "moved");
    assert.equal(moved.locatedSource?.blockId, selected.attrs.blockId);
    assert.equal(moved.locatedSource?.revision, 2);
    const current = await a.read<DocumentDetail>(path);
    await a.write(path, {
        ...save,
        base: { revision: 2, digest: current.digest },
        body: doc(intro, copy),
        operationId: crypto.randomUUID(),
    });
    const missing = await detail();
    assert.ok(["removed", "ambiguous"].includes(missing.sourceStatus));
    assert.equal(missing.locatedSource, null);
    assert.deepEqual(missing.source, source);
    assert.deepEqual(
        (await a.read<DocumentDetail>(path + "?revision=1")).body,
        data.body,
    );
    await rejected(await c.send(path), 404, "NOT_FOUND");
    await rejected(await c.send(path + "?revision=1"), 404, "NOT_FOUND");
    await rejected(await c.send("/items/" + item.id), 404, "NOT_FOUND");
    assert.deepEqual(
        await c.read("/workspaces/" + workspaceId + "/documents"),
        [],
    );
    await a.write("/projects/" + projectId + "/access", {
        userId: executorId,
        grant: false,
    });
    await rejected(await b.send(lookup), 404, "NOT_FOUND");
    await rejected(await b.post("/documents", data), 404, "NOT_FOUND");
    await rejected(await b.send(path + "?revision=1"), 404, "NOT_FOUND");
    assert.deepEqual(
        await b.read("/workspaces/" + workspaceId + "/documents"),
        [],
    );
});

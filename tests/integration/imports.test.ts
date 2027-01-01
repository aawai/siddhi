import assert from "node:assert/strict";
import { test } from "node:test";
import review from "../fixtures/imports/clarifications.json" with { type: "json" };
import expected from "../fixtures/imports/clarifications.expected.json" with { type: "json" };
import searcher from "../fixtures/imports/searcher.json" with { type: "json" };
import reference from "../fixtures/imports/searcher.expected.json" with { type: "json" };
import type { ProvenanceRecord } from "../../shared/imports.ts";
import type { ItemDetail, Receipt } from "../../shared/items.ts";
import type { DocumentDetail } from "../../shared/documents.ts";
import { plainText } from "../../shared/plain.ts";
import { database } from "../support/database.ts";
import { threePeople, rejected } from "../support/identity.ts";

test("S06 · 旧审核只留历史，现行问题绑定本地答复人和可复核原文，撤权后重放也需核权", async (t) => {
    const db = await database(t);
    const { a, b, c, scope, actorId, executorId, outsiderId } =
        await threePeople(t, db);
    const material = { source: "spec-clarify", review };
    const request = {
        ...scope,
        operationId: crypto.randomUUID(),
        respondentId: actorId,
        material,
    };
    await rejected(await c.post("/imports", request), 404, "NOT_FOUND");
    await rejected(
        await b.post("/imports", { ...request, respondentId: outsiderId }),
        404,
        "NOT_FOUND",
    );
    await rejected(
        await b.post("/imports", {
            ...request,
            material: {
                ...material,
                review: {
                    ...review,
                    removedItems: [{ id: "A1", timeline: [] }],
                },
            },
        }),
        422,
        "INVALID_TRANSITION",
    );
    assert.equal((await db.pool.query("select from documents")).rowCount, 0);
    const post = () => b.write<Receipt>("/imports", request);
    const [doc, again] = await Promise.all([post(), post()]);
    assert.deepEqual(again, doc);
    await rejected(
        await b.post("/imports", { ...request, respondentId: executorId }),
        409,
        "IDEMPOTENCY_CONFLICT",
    );
    const path = "/documents/" + doc.id + "/provenance";
    const record = await a.read<ProvenanceRecord>(path);
    const { entries, ...metadata } = record;
    assert.deepEqual(
        {
            ...metadata,
            entries: entries.map(({ externalId, state, snapshot, digest }) => ({
                externalId,
                state,
                snapshot,
                digest,
            })),
        },
        { ...expected, documentId: doc.id, revision: 1 },
    );
    assert.doesNotMatch(JSON.stringify(entries), /archivist|旧账号|admin/);
    assert.match(
        entries[3].evidence.join("\n"),
        /78686147c6410783[\s\S]*"clarificationId":3[\s\S]*归档批次 12/,
    );
    const detail = await a.read<DocumentDetail>("/documents/" + doc.id);
    assert.equal(detail.authorId, executorId);
    for (const entry of entries) {
        if (entry.state === "withdrawn") {
            assert.equal(entry.itemId, null);
            continue;
        }
        assert.ok(entry.itemId);
        const item = await a.read<ItemDetail>("/items/" + entry.itemId);
        assert.equal(item.ownerId, executorId);
        assert.equal(item.status, "pending");
        assert.equal(item.sourceStatus, "current");
        assert.equal(item.source?.documentId, doc.id);
        assert.equal(
            plainText(
                detail.body.content.find(
                    (block) => block.attrs.blockId === item.source?.blockId,
                )!,
            ),
            entry.snapshot,
        );
        assert.equal(item.questions.length, 1);
        assert.equal(item.questions[0].respondentId, actorId);
        assert.equal(item.questions[0].blocking, true);
        assert.deepEqual(item.questions[0].answers, []);
        assert.deepEqual(item.questions[0].decisions, []);
        assert.deepEqual(
            (
                await b.read<ProvenanceRecord>(
                    "/items/" + entry.itemId + "/provenance",
                )
            ).entries,
            [entry],
        );
    }
    assert.equal((await db.pool.query("select from items")).rowCount, 4);
    assert.equal((await db.pool.query("select from signatures")).rowCount, 0);
    assert.equal((await db.pool.query("select from accounts")).rowCount, 3);
    const log = await db.pool.query(
        `select a.details from audit a join outbox o on o.audit_id=a.id where a.command='import.create'`,
    );
    assert.deepEqual(log.rows, [{ details: { revision: 1 } }]);
    const itemPath = "/items/" + entries[0].itemId + "/provenance";
    await db.pool.query("update items set archived_at=now() where id=$1", [
        entries[0].itemId,
    ]);
    assert.deepEqual(
        (await b.read<ProvenanceRecord>(path)).entries,
        entries.slice(1),
    );
    await rejected(await c.send(itemPath), 404, "NOT_FOUND");
    await rejected(await c.send(path), 404, "NOT_FOUND");
    await a.write("/projects/" + scope.projectId + "/access", {
        userId: executorId,
        grant: false,
    });
    await rejected(await b.post("/imports", request), 404, "NOT_FOUND");
    await rejected(await b.send(itemPath), 404, "NOT_FOUND");
    await rejected(await b.send(path), 404, "NOT_FOUND");
});

test("S06 · Searcher 原始 UTF-8 字节、版本与附件清单保留，改包失败，重复来源另建而非覆盖", async (t) => {
    const db = await database(t);
    const { a, scope, actorId } = await threePeople(t, db);
    const request = {
        ...scope,
        operationId: crypto.randomUUID(),
        respondentId: actorId,
        material: searcher,
    };
    await rejected(
        await a.post("/imports", {
            ...request,
            material: {
                ...searcher,
                markdown: searcher.markdown.replace(/\r/g, ""),
            },
        }),
        422,
        "INVALID_TRANSITION",
    );
    await rejected(
        await a.post("/imports", {
            ...request,
            material: {
                ...searcher,
                document: { ...searcher.document, links: [] },
            },
        }),
        422,
        "INVALID_TRANSITION",
    );
    await rejected(
        await a.post("/imports", {
            ...request,
            material: {
                ...searcher,
                document: { ...searcher.document, path: "notes/../private.md" },
            },
        }),
        400,
        "INVALID_INPUT",
    );
    const doc = await a.write("/imports", request);
    const saved = await a.read<ProvenanceRecord>(
        "/documents/" + doc.id + "/provenance",
    );
    assert.equal(saved.externalId, reference.externalId);
    assert.equal(saved.sourceRevision, reference.sourceRevision);
    const [entry] = saved.entries;
    assert.equal(entry.snapshot, reference.snapshot);
    assert.equal(entry.digest, reference.digest);
    assert.equal(entry.state, reference.state);
    assert.ok(
        entry.evidence.some((value) =>
            value.includes(reference.attachmentDigest),
        ),
    );
    assert.equal((await db.pool.query("select from attachments")).rowCount, 0);
    const other = await a.write("/imports", {
        ...request,
        operationId: crypto.randomUUID(),
    });
    assert.notEqual(other.id, doc.id);
    assert.equal((await db.pool.query("select from documents")).rowCount, 2);
    assert.deepEqual(
        await a.read("/documents/" + doc.id + "/provenance"),
        saved,
    );
});

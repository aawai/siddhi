import assert from "node:assert/strict";
import { test } from "node:test";
import type { DocumentDetail } from "../../shared/documents.ts";
import type { ItemDetail, Receipt } from "../../shared/items.ts";
import { database } from "../support/database.ts";
import { reconciliation } from "../../shared/reconciliation.ts";
import { lockOperation, transaction } from "../../src/write.ts";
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

test("S06: a negative check fences late writes; retries bind the original request, scope, actor and epoch", async (t) => {
    const db = await database(t);
    const {
        a,
        b,
        c,
        scope,
        projectId,
        actorId,
        workspaceId,
        executorId,
        editor,
    } = await threePeople(t, db);
    const operationId = crypto.randomUUID();
    const lookup =
        "/workspaces/" +
        workspaceId +
        "/receipts/document.create/" +
        operationId;
    const check = lookup + "/check?target=" + projectId;
    const expected = {
        "X-Expected-User-Id": executorId,
        "X-Expected-Epoch": editor.epoch!,
    };
    const data = {
        ...scope,
        operationId,
        title: "创建于旧标签页",
        body: doc(paragraph("仅授权范围可见")),
    };
    const verify = (snapshot: unknown, path = check) =>
        b.post(path, snapshot, expected);
    await rejected(await b.send(lookup), 404, "NOT_FOUND");
    await rejected(
        await b.post(check, data, {}, false),
        400,
        "EXPECTED_SESSION_REQUIRED",
    );
    await rejected(
        await b.post(check, data, {
            ...expected,
            "X-Expected-User-Id": actorId,
        }),
        401,
        "ACCOUNT_CHANGED",
    );
    await rejected(
        await b.post(check, null, {
            ...expected,
            "X-Expected-Epoch": "older:1",
        }),
        401,
        "EPOCH_CHANGED",
    );
    await rejected(
        await b.post("/documents", data, {
            ...expected,
            "X-Expected-User-Id": actorId,
        }),
        401,
        "ACCOUNT_CHANGED",
    );
    await rejected(
        await c.post(check, null, {
            ...expected,
            "X-Expected-User-Id": (await c.who()).user!.id,
        }),
        404,
        "NOT_FOUND",
    );
    await rejected(
        await verify({ ...data, operationId: crypto.randomUUID() }),
        400,
        "INVALID_INPUT",
    );
    await rejected(
        await verify(data, check.replace(projectId, "workspace")),
        400,
        "INVALID_INPUT",
    );
    await transaction(db.pool, async (client) => {
        // The original write is still operating under the same browser session.
        const active = await client.query(
            "select from sessions where user_id=$1 for share",
            [executorId],
        );
        assert.equal(active.rowCount, 1);
        await lockOperation(client, {
            actorId: executorId,
            workspaceId,
            command: "document.create",
            operationId,
        });
        assert.deepEqual(await (await verify(data)).json(), {
            state: "processing",
        });
    });
    assert.equal(
        (await db.pool.query("select from document_write_fences")).rowCount,
        0,
    );
    const absent = reconciliation.parse(await (await verify(data)).json());
    assert.ok(absent.state === "absent" && absent.retryToken);
    await rejected(await b.post("/documents", data), 409, "WRITE_FENCED");
    await rejected(
        await verify({ ...data, title: "夹带后续编辑" }),
        409,
        "IDEMPOTENCY_CONFLICT",
    );
    await rejected(
        await verify(null, check.replace(projectId, "workspace")),
        404,
        "NOT_FOUND",
    );
    const retry = reconciliation.parse(await (await verify(data)).json());
    assert.ok(retry.state === "absent" && retry.retryToken);
    await rejected(
        await b.post("/documents", data, {
            ...expected,
            "X-Document-Retry": absent.retryToken,
        }),
        409,
        "WRITE_FENCED",
    );
    const headers = { ...expected, "X-Document-Retry": retry.retryToken };
    await rejected(
        await b.post("/documents", { ...data, title: "后续编辑" }, headers),
        409,
        "IDEMPOTENCY_CONFLICT",
    );
    assert.equal((await db.pool.query("select from documents")).rowCount, 0);
    const created = (await (
        await b.post("/documents", data, headers)
    ).json()) as Receipt;
    assert.equal(created.operationId, operationId);
    assert.deepEqual(await (await verify(null)).json(), {
        state: "committed",
        receipt: created,
    });
    assert.deepEqual(await b.write("/documents", data), created);
    assert.equal((await db.pool.query("select from documents")).rowCount, 1);
    assert.equal(
        (
            await db.pool.query(
                "select from audit where command='document.create'",
            )
        ).rowCount,
        1,
    );
    const path = "/documents/" + created.id;
    const original = await b.read<DocumentDetail>(path);
    const save = {
        operationId: crypto.randomUUID(),
        base: { revision: 1, digest: original.digest },
        title: "修订二",
        body: data.body,
    };
    const saveCheck =
        "/workspaces/" +
        workspaceId +
        "/receipts/document.save/" +
        save.operationId +
        "/check?target=" +
        created.id;
    const second = reconciliation.parse(
        await (await verify(save, saveCheck)).json(),
    );
    assert.ok(second.state === "absent" && second.retryToken);
    await rejected(await b.post(path, save), 409, "WRITE_FENCED");
    await a.write(path, {
        ...save,
        operationId: crypto.randomUUID(),
        title: "先提交的远端版本",
    });
    await rejected(
        await b.post(path, save, {
            ...expected,
            "X-Document-Retry": second.retryToken,
        }),
        409,
        "DOCUMENT_STALE",
    );
    const lostId = crypto.randomUUID();
    const lost = check.replace(operationId, lostId);
    assert.deepEqual(await (await verify(null, lost)).json(), {
        state: "absent",
        retryToken: null,
    });
    const late = { ...data, operationId: lostId };
    assert.deepEqual(await (await verify(late, lost)).json(), {
        state: "absent",
        retryToken: null,
    });
    await rejected(await b.post("/documents", late), 409, "WRITE_FENCED");
    await a.write("/projects/" + projectId + "/access", {
        userId: executorId,
        grant: false,
    });
    for (const url of [
        check,
        lost,
        saveCheck,
        check.replace(operationId, crypto.randomUUID()),
    ])
        await rejected(await verify(null, url), 404, "NOT_FOUND");
    await rejected(await b.post("/documents", data, headers), 404, "NOT_FOUND");
});

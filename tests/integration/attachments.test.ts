import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { database } from "../support/database.ts";
import { collectUnused } from "../../src/backups/collection.ts";
import { createBackup } from "../../src/database/backup.ts";
import {
    threePeople,
    rejected,
    type browserClient,
} from "../support/identity.ts";
import {
    attachmentPath,
    chunkBytes,
    type AttachmentInfo,
    type AttachmentStart,
} from "../../shared/attachments.ts";
import type { DocumentDetail } from "../../shared/documents.ts";
import { selection } from "../support/delivery.ts";

const digest = (data: Uint8Array) =>
    createHash("sha256").update(data).digest("hex");
function chunks(
    client: ReturnType<typeof browserClient>,
    origin: string,
    id: string,
) {
    return (offset: number, bytes: Uint8Array<ArrayBuffer>) =>
        client.send(`/attachments/${id}/chunks?offset=${offset}`, {
            method: "POST",
            headers: {
                Origin: origin,
                "Content-Type": "application/octet-stream",
            },
            body: bytes,
        });
}

test("附件续传：分片不可改写，发布只一次，读取、导出和复核依赖实时权限", async (t) => {
    const db = await database(t);
    const people = await threePeople(t, db);
    const { a, b, c, api, scope, executorId } = people;
    const { id: itemId } = await a.write("/items", {
        ...scope,
        title: "样片",
        operationId: crypto.randomUUID(),
    });
    const data = Buffer.alloc(chunkBytes + 37, 5);
    data.write("end", chunkBytes);
    const start: AttachmentStart = {
        itemId,
        operationId: crypto.randomUUID(),
        name: "队列 V1.dat",
        mime: "application/octet-stream",
        bytes: data.length,
        expectedDigest: digest(data),
    };
    await rejected(
        await b.post("/attachments", start, {}, false),
        400,
        "EXPECTED_SESSION_REQUIRED",
    );
    const pending = await b.write<AttachmentInfo>("/attachments", start);
    const path = "/attachments/" + pending.id;
    const file = path + "/content";
    const send = chunks(b, api.origin, pending.id);
    assert.deepEqual(await b.write("/attachments", start), pending);
    await rejected(
        await b.post("/attachments", { ...start, name: "变更" }),
        409,
        "IDEMPOTENCY_CONFLICT",
    );
    await rejected(await c.post("/attachments", start), 404, "NOT_FOUND");
    await rejected(await a.send(file), 404, "NOT_FOUND");
    await rejected(
        await chunks(a, api.origin, pending.id)(0, data.subarray(0, 1)),
        404,
        "NOT_FOUND",
    );
    await rejected(await b.post(path + "/complete"), 422, "INVALID_TRANSITION");
    await rejected(await send(1, data.subarray(1, 2)), 409, "OFFSET_CONFLICT");
    await rejected(await send(0, data), 413, "TOO_LARGE");
    const first = data.subarray(0, chunkBytes);
    assert.equal((await send(0, first)).status, 200);
    await db.pool.query(
        "update attachments set updated_at=now()-interval '8 days' where id=$1",
        [pending.id],
    );
    const repeated = await Promise.all([send(0, first), send(0, first)]);
    await collectUnused(db);
    for (const response of repeated)
        assert.deepEqual(await b.json(response), { received: chunkBytes });
    await rejected(
        await send(0, Buffer.from("changed")),
        409,
        "OFFSET_CONFLICT",
    );
    assert.equal((await b.read<AttachmentInfo>(path)).received, chunkBytes);
    assert.equal(
        (await send(chunkBytes, data.subarray(chunkBytes))).status,
        200,
    );
    const info = await b.write<AttachmentInfo>(path + "/complete");
    assert.equal(info.digest, start.expectedDigest);
    assert.deepEqual(await b.write(path + "/complete"), info);
    assert.equal(
        (
            await db.pool.query(
                "select from audit where command='attachment.complete' and resource_id=$1",
                [info.id],
            )
        ).rowCount,
        1,
    );
    assert.deepEqual(
        Buffer.from(await (await a.send(file)).arrayBuffer()),
        data,
    );
    const part = await a.send(file, { headers: { Range: "bytes=-37" } });
    assert.equal(part.status, 206);
    assert.equal(
        part.headers.get("content-range"),
        `bytes ${chunkBytes}-${data.length - 1}/${data.length}`,
    );
    assert.deepEqual(
        Buffer.from(await part.arrayBuffer()),
        data.subarray(chunkBytes),
    );
    assert.equal(
        (await b.send(file, { headers: { Range: "bytes=99999999-" } })).status,
        416,
    );
    await rejected(await c.send(file), 404, "NOT_FOUND");
    await a.write(`/projects/${scope.projectId}/access`, {
        userId: executorId,
        grant: false,
    });
    await rejected(await b.send(file), 404, "NOT_FOUND");
    await rejected(
        await b.send(`/items/${itemId}/attachments`),
        404,
        "NOT_FOUND",
    );
    await rejected(await b.post(path + "/complete"), 404, "NOT_FOUND");
    await rejected(await b.post("/attachments", start), 404, "NOT_FOUND");
});

test("空间配额串行预留，校验失败不发布，同一摘要不能绕过另一个宿主授权", async (t) => {
    const db = await database(t);
    const p = await threePeople(t, db);
    const { a, b, api, workspaceId, scope } = p;
    const { id: itemId } = await a.write("/items", {
        ...scope,
        title: "配额",
        operationId: crypto.randomUUID(),
    });
    const config = `/workspaces/${workspaceId}/storage`;
    await rejected(await b.post(config, { quota: 10 }), 403, "FORBIDDEN");
    await a.write(config, { quota: 10 });
    const input = {
        itemId,
        name: "核对.txt",
        bytes: 7,
        mime: "text/plain",
        expectedDigest: "0".repeat(64),
    };
    const results = await Promise.all(
        [a, b].map((client) =>
            client.post("/attachments", {
                ...input,
                operationId: crypto.randomUUID(),
            }),
        ),
    );
    const index = results.findIndex((r) => r.ok);
    assert.ok(index >= 0);
    await rejected(results[1 - index], 422, "QUOTA_EXCEEDED");
    const user = [a, b][index];
    const { id } = await user.json<AttachmentInfo>(results[index]);
    const data = Buffer.from("example");
    await user.json(await chunks(user, api.origin, id)(0, data));
    await rejected(
        await user.post("/attachments/" + id + "/complete"),
        422,
        "DIGEST_MISMATCH",
    );
    await rejected(
        await user.send("/attachments/" + id + "/content"),
        404,
        "NOT_FOUND",
    );
    await user.write("/attachments/" + id + "/cancel");
    await a.write(config, { quota: 1000 });
    const { id: privateId } = await a.write("/items", {
        ...scope,
        private: true,
        title: "个人",
        operationId: crypto.randomUUID(),
    });
    for (const target of [itemId, privateId]) {
        const info = await a.write<AttachmentInfo>("/attachments", {
            ...input,
            itemId: target,
            expectedDigest: digest(data),
            operationId: crypto.randomUUID(),
        });
        await a.json(await chunks(a, api.origin, info.id)(0, data));
        await a.write(`/attachments/${info.id}/complete`);
        assert.equal(
            (await b.send(`/attachments/${info.id}/content`)).status,
            target === itemId ? 200 : 404,
        );
    }
    assert.equal(
        (await db.pool.query("select from storage_objects")).rowCount,
        1,
    );
    assert.deepEqual(await b.read(config), {
        quota: 1000,
        used: 7,
        reserved: 0,
    });
    assert.deepEqual(await a.read(config), {
        quota: 1000,
        used: 14,
        reserved: 0,
    });
});

test("文档图片固定同文档已完成的真实图片，拒绝外链、伪类型与跨文档引用", async (t) => {
    const db = await database(t);
    const p = await threePeople(t, db);
    const { a, api } = p;
    const one = await selection(p, "图片一");
    const two = await selection(p, "图片二");
    const original = await a.read<DocumentDetail>(
        "/documents/" + one.source.documentId,
    );
    async function upload(data: Buffer<ArrayBuffer>) {
        const { id } = await a.write("/attachments", {
            documentId: original.id,
            operationId: crypto.randomUUID(),
            name: "原图.png",
            mime: "image/png",
            bytes: data.length,
        });
        await a.json(await chunks(a, api.origin, id)(0, data));
        return id;
    }
    const fake = await upload(Buffer.from("<html>错误</html>"));
    await rejected(
        await a.post(`/attachments/${fake}/complete`),
        422,
        "INVALID_MEDIA",
    );
    const id = await upload(
        Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
            "base64",
        ),
    );
    function link(doc: DocumentDetail, src = attachmentPath(id)) {
        return a.post("/documents/" + doc.id, {
            operationId: crypto.randomUUID(),
            base: { revision: doc.revision, digest: doc.digest },
            title: doc.title,
            body: {
                type: "doc",
                content: [
                    {
                        type: "paragraph",
                        attrs: { blockId: crypto.randomUUID() },
                        content: [
                            {
                                type: "image",
                                attrs: { src, alt: "附件", title: "" },
                            },
                        ],
                    },
                ],
            },
        });
    }
    await rejected(await link(original), 422, "INVALID_TRANSITION");
    await a.write(`/attachments/${id}/complete`);
    await rejected(
        await link(
            await a.read<DocumentDetail>("/documents/" + two.source.documentId),
        ),
        422,
        "INVALID_TRANSITION",
    );
    await rejected(
        await link(original, "https://example.invalid/p.png"),
        400,
        "INVALID_INPUT",
    );
    await a.json(await link(original));
    const { rows } = await db.pool.query(
        "select document_id,revision,attachment_id from document_attachments where document_id=$1",
        [original.id],
    );
    assert.deepEqual(rows, [
        { document_id: original.id, revision: 2, attachment_id: id },
    ]);
    const newer = await a.read<DocumentDetail>("/documents/" + original.id);
    await a.write("/documents/" + original.id, {
        operationId: crypto.randomUUID(),
        title: original.title,
        base: { revision: newer.revision, digest: newer.digest },
        body: {
            type: "doc",
            content: [
                {
                    type: "paragraph",
                    attrs: { blockId: crypto.randomUUID() },
                    content: [{ type: "text", text: "图片已删除" }],
                },
            ],
        },
    });
    await createBackup(db, "manual");
    await db.pool.query(
        "delete from document_attachments where document_id=$1 and revision=2",
        [original.id],
    );
    await assert.rejects(createBackup(db, "manual"), {
        code: "ATTACHMENT_BINDING_MISMATCH",
    });
});

import assert from "node:assert/strict";
import { test } from "node:test";
import type { DocumentDetail, ProseNode } from "../../shared/documents.ts";
import { attachmentPath } from "../../shared/attachments.ts";
import type { ItemDetail } from "../../shared/items.ts";
import { database } from "../support/database.ts";
import { rejected, threePeople } from "../support/identity.ts";

test("图片替换、交换与字面占位符不能冒充原选区或上下文，历史引用不变", async (t) => {
    const db = await database(t);
    const { a, b, api, scope, executorId } = await threePeople(t, db);
    const blockId = crypto.randomUUID();
    const title = "图片复核";
    const { id } = await a.write("/documents", {
        ...scope,
        operationId: crypto.randomUUID(),
        title,
        body: {
            type: "doc",
            content: [{ type: "paragraph", attrs: { blockId } }],
        },
    });
    const path = "/documents/" + id;
    const bytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
    );
    async function upload(name: string) {
        const file = await a.write("/attachments", {
            documentId: id,
            name,
            operationId: crypto.randomUUID(),
            mime: "image/png",
            bytes: bytes.length,
        });
        const filePath = "/attachments/" + file.id;
        await a.json(
            await a.send(filePath + "/chunks?offset=0", {
                method: "POST",
                headers: {
                    Origin: api.origin,
                    "Content-Type": "application/octet-stream",
                },
                body: bytes,
            }),
        );
        await a.write(filePath + "/complete");
        return {
            type: "image",
            attrs: { src: attachmentPath(file.id), alt: "图片" },
        };
    }
    const first = await upload("原图.png");
    const second = await upload("另图.png");
    const text = (value: string) => ({ type: "text", text: value });
    async function save(left: ProseNode, right: ProseNode, prefix = "") {
        const { revision, digest } = await a.read<DocumentDetail>(path);
        await a.write(path, {
            operationId: crypto.randomUUID(),
            title,
            base: { revision, digest },
            body: {
                type: "doc",
                content: [
                    {
                        type: "paragraph",
                        attrs: { blockId },
                        content: [
                            text(prefix + "前"),
                            left,
                            text("判定"),
                            right,
                        ],
                    },
                ],
            },
        });
    }
    await save(first, second);
    async function anchor(start: number, quote: string) {
        const source = {
            documentId: id,
            revision: 2,
            blockId,
            start,
            end: start + quote.length,
            quote,
        };
        const item = await a.write("/items", {
            ...scope,
            title,
            operationId: crypto.randomUUID(),
            source,
            question: {
                body: "是否相同？",
                respondentId: executorId,
                blocking: true,
            },
        });
        return async (status: string) => {
            const detail = await b.read<ItemDetail>("/items/" + item.id);
            assert.deepEqual(detail.source, source);
            assert.equal(detail.sourceStatus, status);
            if (status === "changed") assert.equal(detail.locatedSource, null);
            else assert.equal(detail.locatedSource?.start, start + 2);
        };
    }
    const image = await anchor(1, "\uFFFC判定");
    const nearby = await anchor(2, "判定");
    await save(second, first);
    await image("changed");
    await nearby("changed");
    await save(second, second);
    await image("changed");
    await save(text("\uFFFC"), second);
    await image("changed");
    await save(first, second, "\uFFFC外");
    await image("moved");
    await nearby("moved");
});

test("表格单元格可引用，畸形列和外部图片不能写入下一版", async (t) => {
    const db = await database(t);
    const { a, b, scope, executorId } = await threePeople(t, db);
    const text = { type: "text", text: "决定", marks: [{ type: "strong" }] };
    const header = {
        type: "table_header_row",
        content: [
            {
                type: "table_header",
                content: [{ type: "paragraph", content: [text] }],
            },
        ],
    };
    const cell = {
        type: "table_cell",
        content: [
            {
                type: "paragraph",
                content: [{ type: "text", text: "沿用原案" }],
            },
        ],
    };
    const row = { type: "table_row", content: [cell] };
    const blockId = crypto.randomUUID();
    const table = { type: "table", attrs: { blockId }, content: [header, row] };
    const title = "表格复核";
    const { id } = await a.write("/documents", {
        ...scope,
        operationId: crypto.randomUUID(),
        title,
        body: { type: "doc", content: [table] },
    });
    const path = "/documents/" + id;
    const original = await b.read<DocumentDetail>(path);
    assert.deepEqual(original.body.content, [table]);
    const source = {
        documentId: id,
        revision: 1,
        blockId,
        start: 3,
        end: 7,
        quote: "沿用原案",
    };
    const item = await a.write("/items", {
        ...scope,
        title: "是否沿用",
        operationId: crypto.randomUUID(),
        source,
        question: {
            body: "是否沿用原案？",
            respondentId: executorId,
            blocking: true,
        },
    });
    assert.deepEqual(
        (await b.read<{ source: unknown }>("/items/" + item.id)).source,
        source,
    );
    const invalid: ProseNode[] = [
        { ...table, content: [header, { ...row, content: [cell, cell] }] },
        {
            ...table,
            content: [
                header,
                { ...row, content: [{ ...cell, attrs: { rowspan: 2 } }] },
            ],
        },
        {
            type: "paragraph",
            attrs: { blockId },
            content: [
                {
                    type: "image",
                    attrs: {
                        src: "https://media.invalid/img.png",
                        alt: "远端",
                    },
                },
            ],
        },
    ];
    for (const block of invalid) {
        await rejected(
            await b.post(path, {
                title,
                operationId: crypto.randomUUID(),
                base: { revision: 1, digest: original.digest },
                body: { type: "doc", content: [block] },
            }),
            400,
            "INVALID_INPUT",
        );
    }
    const current = await b.read<DocumentDetail>(path);
    assert.equal(current.revision, 1);
    assert.deepEqual(current.body, original.body);
});

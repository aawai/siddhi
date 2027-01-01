import assert from "node:assert/strict";
import test from "node:test";
import type { DocumentDetail } from "../../shared/documents.ts";
import { suggestionPage } from "../../shared/suggestions.ts";
import { database } from "../support/database.ts";
import { rejected, threePeople } from "../support/identity.ts";

const op = () => crypto.randomUUID();

test("M6-02b | 引用块内唯一选区移到同级段落时，旧建议不能写入新段落", async (t) => {
    const { a, b, scope } = await threePeople(t, await database(t));
    const blockId = op();
    const title = "签署记录";
    const quote = "保留全部签署历史";
    const body = (first: string, second: string) => ({
        type: "doc",
        content: [
            {
                type: "blockquote",
                attrs: { blockId },
                content: [first, second].map((text) => ({
                    type: "paragraph",
                    content: [{ type: "text", text }],
                })),
            },
        ],
    });
    const { id } = await a.write("/documents", {
        ...scope,
        operationId: op(),
        title,
        body: body("甲：" + quote, "乙：无"),
    });
    const path = "/documents/" + id;
    const { revision, digest } = await a.read<DocumentDetail>(path);
    const { id: suggestionId } = await b.write(path + "/suggestions", {
        operationId: op(),
        source: {
            documentId: id,
            revision,
            blockId,
            start: 2,
            end: 2 + quote.length,
            quote,
        },
        digest,
        replacement: "归档已签版本",
    });
    const moved = body("甲：无", "乙：" + quote);
    await a.write(path, {
        operationId: op(),
        base: { revision, digest },
        title,
        body: moved,
    });
    await rejected(
        await a.post(path + "/suggestions/decisions", {
            operationId: op(),
            suggestionId,
            revision,
            digest,
            decision: "accept",
        }),
        409,
        "SUGGESTION_CONFLICT",
    );
    const current = await a.read<DocumentDetail>(path);
    assert.equal(current.revision, 2);
    assert.deepEqual(current.body, moved);
    const pending = suggestionPage.parse(await b.read(path + "/suggestions"));
    assert.deepEqual(
        pending.rows.map((row) => [row.id, row.decision]),
        [[suggestionId, null]],
    );
});

test("M6-02b | 两侧编辑可证时保留共同链接，拒绝重复文本和不同链接", async (t) => {
    const { a, b, scope } = await threePeople(t, await database(t));
    const blockId = op();
    const title = "原文两侧改动";
    const link = {
        type: "link",
        attrs: { href: "https://example.invalid/guide" },
    };
    const other = {
        type: "link",
        attrs: { href: "https://example.invalid/update" },
    };
    const body = (left: string, right: string) => ({
        type: "doc",
        content: [
            {
                type: "paragraph",
                attrs: { blockId },
                content: [
                    { type: "text", text: left + "（" },
                    { type: "text", text: "唯一", marks: [link] },
                    {
                        type: "text",
                        text: "原文",
                        marks: [link, { type: "strong" }],
                    },
                    { type: "text", text: "）" + right },
                    { type: "text", text: "旧", marks: [link] },
                    { type: "text", text: "新", marks: [other] },
                ],
            },
        ],
    });
    const { id } = await a.write("/documents", {
        ...scope,
        operationId: op(),
        title,
        body: body("甲", "乙"),
    });
    const path = "/documents/" + id;
    const proposals = path + "/suggestions";
    const read = () => a.read<DocumentDetail>(path);
    const propose = async (start: number, quote: string) => {
        const { revision, digest } = await read();
        const { id: suggestionId } = await b.write(proposals, {
            operationId: op(),
            source: {
                documentId: id,
                revision,
                blockId,
                start,
                end: start + quote.length,
                quote,
            },
            digest,
            replacement: quote === "替代文字" ? "另文" : "替代文字",
        });
        return {
            operationId: op(),
            suggestionId,
            revision,
            digest,
            decision: "accept",
        };
    };
    const edit = await propose(2, "唯一原文");
    const split = await propose(8, "旧新");
    await a.write(path, {
        operationId: op(),
        title,
        base: { revision: edit.revision, digest: edit.digest },
        body: body("丙", "丁"),
    });
    await rejected(
        await a.post(proposals + "/decisions", split),
        409,
        "SUGGESTION_CONFLICT",
    );
    await a.write(proposals + "/decisions", edit);
    const updated = await read();
    assert.deepEqual(updated.body.content[0].content?.[1], {
        type: "text",
        text: "替代文字",
        marks: [link],
    });
    const again = await propose(2, "替代文字");
    const block = updated.body.content[0];
    block.content!.push({ type: "text", text: "替代文字" });
    await a.write(path, {
        operationId: op(),
        title,
        base: { revision: updated.revision, digest: updated.digest },
        body: updated.body,
    });
    await rejected(
        await a.post(proposals + "/decisions", again),
        409,
        "SUGGESTION_CONFLICT",
    );
});
test("M6-02b | 同一建议并发采纳和拒绝只能有一个回执，保留选区周围标记", async (t) => {
    const { a, b, scope } = await threePeople(t, await database(t));
    const blockId = op();
    const left = { type: "text", text: "保留左", marks: [{ type: "strong" }] };
    const right = {
        type: "text",
        text: "右原文",
        marks: [{ type: "emphasis" }],
    };
    const content = [
        left,
        right,
        { type: "hardbreak" },
        { type: "text", text: "第二行" },
    ];
    const { id } = await a.write("/documents", {
        ...scope,
        operationId: op(),
        title: "并发裁决",
        body: {
            type: "doc",
            content: [{ type: "paragraph", attrs: { blockId }, content }],
        },
    });
    const path = "/documents/" + id;
    const { digest, revision } = await a.read<DocumentDetail>(path);
    const proposals = path + "/suggestions";
    const source = {
        documentId: id,
        blockId,
        revision,
        start: 2,
        end: 4,
        quote: "左右",
    };
    await rejected(
        await b.post(proposals, {
            operationId: op(),
            source: { ...source, start: 5, end: 8, quote: "文\n第" },
            digest,
            replacement: "",
        }),
        422,
        "INVALID_TRANSITION",
    );
    const { id: suggestionId } = await b.write(proposals, {
        operationId: op(),
        source,
        digest,
        replacement: "两侧",
    });
    const decisions = await Promise.all(
        ["accept", "reject"].map((decision) =>
            a.post(proposals + "/decisions", {
                operationId: op(),
                digest,
                revision,
                suggestionId,
                decision,
            }),
        ),
    );
    assert.deepEqual(decisions.map((r) => r.status).sort(), [200, 409]);
    await rejected(
        decisions.find((r) => !r.ok)!,
        409,
        "SUGGESTION_STALE",
    );
    const winner = decisions[0].ok ? "accept" : "reject";
    const closed = suggestionPage.parse(
        await b.read(proposals + "?view=closed"),
    );
    assert.equal(closed.rows[0].decision, winner);
    const actual = await a.read<DocumentDetail>(path);
    assert.equal(actual.revision, closed.rows[0].decidedRevision);
    assert.equal(actual.revision, winner === "accept" ? 2 : 1);
    assert.deepEqual(
        actual.body.content[0].content,
        winner === "accept"
            ? [
                  { ...left, text: "保留" },
                  { type: "text", text: "两侧" },
                  { ...right, text: "原文" },
                  ...content.slice(2),
              ]
            : content,
    );
});

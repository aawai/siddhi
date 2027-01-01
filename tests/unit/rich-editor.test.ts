import assert from "node:assert/strict";
import { test } from "node:test";
import { Editor, parserCtx } from "@milkdown/kit/core";
import { TextSelection } from "@milkdown/kit/prose/state";
import { bodyFrom } from "../../web/src/documents/editor/blocks.ts";
import {
    configure,
    markdown,
    parse,
    preset,
} from "../../web/src/documents/editor/markdown.ts";
import { selectedText } from "../../web/src/documents/editor/text-range.ts";
import { validBody } from "../../src/documents/body.ts";
import { attachmentPath } from "../../shared/attachments.ts";
import { body, type ProseNode } from "../../shared/documents.ts";
import { plainText } from "../../shared/plain.ts";

const path = attachmentPath("01930799-74d1-7ba7-8686-cc1c1a1c0090");
const sample = [
    "## 任务记录",
    "重复",
    "重复",
    '| 条目 | 状态 |\n| :--- | ---: |\n| [**说明** 与 `代码`](https://example.org/ "题") | a\\|b&#10;续行 |',
    "```ts title=示例\nconst code = '```'\n```",
    `前![截屏](${path} "标题")后`,
    "> - **实验**\n>   - *核对*",
].join("\n\n");

test("GFM、嵌套标记和图片保持内容、重复块身份与引用偏移", async (t) => {
    const editor = await Editor.make()
        .enableView(false)
        .config(configure)
        .use(preset)
        .create();
    t.after(async () => {
        await editor.destroy();
    });
    const { ctx } = editor;
    const initial = ctx.get(parserCtx)("原稿");
    for (const value of [
        "## 标题&#10;续行\n\n普通\n折行",
        "**粗体与 *斜体* 及 `代码`**",
        "[**标题** 与 *说明*](https://example.org/)",
        "[![预览](" + path + ")](https://example.org/)",
        "|头|\n|---|\n|`a\\|b`|",
        "~~~\n代码\n~~~",
        "## 甲&#xA;乙\n\n尾&#10;",
        "## 复核\n\n保留 **强调** 与 `code`\n\n> 引文\n\n重复\n\n重复",
        "网址 https://example.org/",
        "`&#10;`\n\n~~~\n&#10;\n~~~",
    ]) {
        const parsed = parse(ctx, initial, value);
        assert.ok(parse(ctx, parsed, markdown(ctx, parsed)).eq(parsed), value);
    }
    const doc = parse(ctx, initial, sample);
    const original = body.parse(bodyFrom(doc));
    assert.ok(validBody({ body: original }));
    const source = markdown(ctx, doc);
    assert.ok(source.includes(path));
    assert.ok(source.includes("ts title=示例"));
    const again = parse(ctx, doc, "插入前言\n\n" + source);
    assert.deepEqual(
        body.parse(bodyFrom(again)).content.slice(1),
        original.content,
    );
    assert.notEqual(
        original.content[1].attrs.blockId,
        original.content[2].attrs.blockId,
    );
    assert.equal(
        plainText(original.content[3]),
        "条目\n状态\n说明 与 代码\na|b\n续行",
    );
    assert.equal(plainText(original.content[5]), "前\uFFFC后");
    doc.descendants((node, pos) => {
        if (node.text === "后" || node.text === "续行") {
            const selection = selectedText(
                TextSelection.create(doc, pos, pos + node.nodeSize),
            );
            assert.equal(selection?.quote, node.text);
            if (node.text === "后") assert.equal(selection?.start, 2);
        }
    });
    for (const invalid of [
        "![图](https://example.org/p.png)",
        "![图](data:image/png;base64,YQ==)",
        "![图](//example.org/a)",
        `![图](${path}?a=1)`,
        "<img src=x>",
        "[unused]: https://example.org/",
        "- [x] 完成",
        "~~删除~~",
        "| a |\n|---|\n| 1 | 2 |",
    ]) {
        assert.throws(() => parse(ctx, doc, invalid), /不支持/);
    }
});

test("拒绝畸形表格、非受控图片和代码块内的嵌套标记", () => {
    const attrs = { blockId: crypto.randomUUID() };
    function valid(type: string, ...content: ProseNode[]) {
        return validBody({
            body: { type: "doc", content: [{ type, attrs, content }] },
        });
    }
    const image = (src: string) => ({
        type: "image",
        attrs: { src, alt: "说明" },
    });
    assert.ok(valid("paragraph", image(path)));
    for (const src of [
        "https://example.org/1.jpg",
        path + "#x",
        path.replace(/[0-9a-f-]{36}/, "-".repeat(36)),
    ])
        assert.equal(valid("paragraph", image(src)), false);
    assert.equal(
        valid("code_block", {
            type: "text",
            text: "a",
            marks: [{ type: "strong" }],
        }),
        false,
    );
    const paragraph = { type: "paragraph", content: [image(path)] };
    const head = {
        type: "table_header_row",
        content: [{ type: "table_header", content: [paragraph] }],
    };
    const cell = { type: "table_cell", content: [paragraph] };
    const row = { type: "table_row", content: [cell] };
    assert.ok(valid("table", head, row));
    assert.equal(valid("table", row, row), false);
    for (const content of [
        [cell, cell],
        [{ ...cell, attrs: { rowspan: 3 } }],
        [{ ...cell, content: [paragraph, paragraph] }],
        [{ ...cell, attrs: { alignment: "right" } }],
    ])
        assert.equal(valid("table", head, { ...row, content }), false);
});

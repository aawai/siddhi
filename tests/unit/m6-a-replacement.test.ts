import assert from "node:assert/strict";
import { test } from "node:test";
import { Schema, Slice } from "@milkdown/kit/prose/model";
import { StepMap } from "@milkdown/kit/prose/transform";
import { EditorState, type Transaction } from "@milkdown/kit/prose/state";
import { history, undo, redo, closeHistory } from "@milkdown/kit/prose/history";
import { historyGuard } from "../../web/src/documents/editor/history-guard.ts";
import { findDocumentText } from "../../web/src/documents/editor/navigation/document-find.ts";
import { ReplaceHits } from "../../web/src/documents/editor/navigation/replacement-step.ts";

const schema = new Schema({
    nodes: {
        doc: { content: "block+" },
        paragraph: { group: "block", content: "text*" },
        code_block: { group: "block", content: "text*", code: true, marks: "" },
        plain: { group: "block", content: "text*", marks: "" },
        text: {},
        table: { group: "block", content: "row+" },
        row: { content: "cell+" },
        cell: { content: "paragraph" },
    },
    marks: {
        strong: {},
        inlineCode: { code: true },
        link: { attrs: { href: {} } },
    },
});
const paragraph = (text: string) =>
    schema.node("paragraph", null, text ? schema.text(text) : undefined);

test("S06 大量间隔命中增量替换，逆操作跳过已删除的间隔", () => {
    const text = "甲乙".repeat(10000);
    const doc = schema.node("doc", null, paragraph(text));
    const step = ReplaceHits.create(doc, findDocumentText(doc, "甲"), "丙丁");
    const result = step.apply(doc).doc!;
    assert.equal(result.textContent, "丙丁乙".repeat(10000));
    const inverse = step.invert();
    const shortened = result.replace(3, 4, Slice.empty);
    const mapped = inverse.map(new StepMap([3, 1, 0]))!;
    assert.equal(
        mapped.apply(shortened).doc!.textContent,
        "甲" + text.slice(2),
    );
});
test("S06 表格内跨样式替换、相邻删除与空单元格可逐字还原", () => {
    const first = schema.node("paragraph", null, [
        schema.text("中", [schema.mark("strong")]),
        schema.text("国"),
    ]);
    const doc = schema.node(
        "doc",
        null,
        schema.node(
            "table",
            null,
            schema.node("row", null, [
                schema.node("cell", null, first),
                schema.node("cell", null, paragraph("中国中国")),
            ]),
        ),
    );
    const hits = findDocumentText(doc, "中国");
    for (const replacement of ["副本", ""]) {
        const step = ReplaceHits.create(doc, hits, replacement);
        const result = step.apply(doc).doc!;
        assert.equal(result.textContent, replacement.repeat(3));
        if (replacement)
            assert.equal(
                result.firstChild!.firstChild!.firstChild!.firstChild!
                    .firstChild!.marks[0].type.name,
                "strong",
            );
        assert.ok(step.invert().apply(result).doc!.eq(doc));
    }
});
for (const overlap of ["宽替换缩短", "链接目标变更"])
    test("S06 拒绝未经证明的跨版本重做：" + overlap, () => {
        let warning = "";
        let state = EditorState.create({
            schema,
            doc: schema.node("doc", null, paragraph("甲乙甲")),
            plugins: [
                history(),
                historyGuard((s) => {
                    warning = s;
                }),
            ],
        });
        const dispatch = (tr: Transaction) => {
            state = state.apply(tr);
        };
        const wide = overlap === "宽替换缩短";
        dispatch(
            wide
                ? state.tr.insertText("丙乙丙", 1, 4)
                : state.tr.addMark(
                      2,
                      3,
                      schema.mark("link", { href: "https://example.org/a" }),
                  ),
        );
        undo(state, dispatch);
        assert.equal(state.doc.textContent, "甲乙甲");
        const remote = wide
            ? state.tr.delete(2, 3)
            : state.tr.addMark(
                  2,
                  3,
                  schema.mark("link", { href: "https://example.org/b" }),
              );
        dispatch(
            closeHistory(remote)
                .setMeta("addToHistory", false)
                .setMeta("remoteRevision", true),
        );
        const current = state.doc;
        redo(state, dispatch);
        assert.match(warning, /会覆盖协作者/);
        assert.ok(state.doc.eq(current));
    });
test("S06 同一文字变为裸链接或行内代码后禁止重放，即使原标记没有变化", () => {
    const url = "https://example.org/a";
    const link = schema.mark("link", { href: url });
    const marked = (text: string) =>
        schema.node(
            "doc",
            null,
            schema.node("paragraph", null, schema.text(text, [link])),
        );
    const initial = marked(url + "站点");
    const step = ReplaceHits.create(
        initial,
        findDocumentText(initial, "example"),
        "changed",
    );
    assert.ok(step.apply(marked(url)).failed);
    const code = schema.node(
        "doc",
        null,
        schema.node(
            "paragraph",
            null,
            schema.text("甲乙", [schema.mark("inlineCode")]),
        ),
    );
    const hits = findDocumentText(code, "甲");
    assert.equal(hits[0].protected, true);
    assert.ok(ReplaceHits.create(code, hits, "丙").apply(code).failed);
});
test("S06 删除加粗文字的逆步骤不能往不允许标记的块插入旧格式", () => {
    const doc = schema.node(
        "doc",
        null,
        schema.node("paragraph", null, [
            schema.text("甲", [schema.mark("strong")]),
            schema.text("乙"),
        ]),
    );
    const step = ReplaceHits.create(doc, findDocumentText(doc, "甲"), "");
    const target = schema.node(
        "doc",
        null,
        schema.node("plain", null, schema.text("乙")),
    );
    assert.ok(step.invert().apply(target).failed);
});
test("S06 批量逆步骤被 PM 跳过时，整次撤销拒绝并可再次提示", () => {
    let warnings = 0;
    let state = EditorState.create({
        schema,
        doc: schema.node("doc", null, [paragraph("甲"), paragraph("甲")]),
        plugins: [history(), historyGuard(() => warnings++)],
    });
    const dispatch = (tr: Transaction) => {
        state = state.apply(tr);
    };
    const step = ReplaceHits.create(
        state.doc,
        findDocumentText(state.doc, "甲"),
        "乙",
    );
    dispatch(state.tr.step(step).insertText("旁", 2));
    dispatch(
        closeHistory(
            state.tr.setNodeMarkup(
                state.doc.child(0).nodeSize,
                schema.nodes.code_block,
            ),
        )
            .setMeta("addToHistory", false)
            .setMeta("remoteRevision", true),
    );
    const current = state.doc;
    undo(state, dispatch);
    undo(state, dispatch);
    assert.equal(warnings, 2);
    assert.ok(state.doc.eq(current));
});

for (const code of [true, false])
    test(
        "S06 本地替换形成" +
            (code ? "连续行内代码" : "裸链接") +
            "可反复撤销重做",
        () => {
            const href = "https://example.org/spec";
            const mark = code
                ? schema.mark("inlineCode")
                : schema.mark("link", { href });
            const marked = (value: string) => schema.text(value, [mark]);
            const label = code ? "和" : "站点";
            const doc = schema.node("doc", null, [
                paragraph(label),
                schema.node(
                    "paragraph",
                    null,
                    code
                        ? [marked("甲"), schema.text(label), marked("乙")]
                        : marked(label),
                ),
            ]);
            const warnings: string[] = [];
            let state = EditorState.create({
                schema,
                doc,
                plugins: [history(), historyGuard((s) => warnings.push(s))],
            });
            const dispatch = (tr: Transaction) => {
                state = state.apply(tr);
            };
            const step = ReplaceHits.create(
                doc,
                findDocumentText(doc, label),
                code ? "" : href,
            );
            dispatch(state.tr.step(step));
            const changed = state.doc;
            assert.ok(
                changed.lastChild!.firstChild!.eq(marked(code ? "甲乙" : href)),
            );
            for (let i = 0; i < 2; i++) {
                undo(state, dispatch);
                assert.ok(state.doc.eq(doc));
                redo(state, dispatch);
                assert.ok(state.doc.eq(changed));
            }
            assert.deepEqual(warnings, []);
            // Change only the protected context. Even the valid first hit must stay put.
            const start = changed.child(0).nodeSize + 1;
            const remote = code
                ? state.tr.replaceWith(start, start + 1, marked("丙"))
                : state.tr.addMark(
                      start,
                      start + href.length,
                      schema.mark("inlineCode"),
                  );
            dispatch(
                closeHistory(remote)
                    .setMeta("addToHistory", false)
                    .setMeta("remoteRevision", true),
            );
            const current = state.doc;
            undo(state, dispatch);
            assert.ok(state.doc.eq(current));
            assert.match(warnings[0], /会覆盖协作者/);
        },
    );

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Block } from "../../shared/documents.ts";
import { mergeDraft } from "../../web/src/documents/merge.ts";
const paragraph = (blockId: string, text: string): Block => ({
    type: "paragraph",
    attrs: { blockId },
    content: [{ type: "text", text }],
});
const draft = (...content: Block[]) => ({
    title: "说明",
    private: false,
    body: { type: "doc" as const, content },
});
const a = paragraph("a", "开篇"),
    b = paragraph("b", "甲方与乙方核对修订"),
    c = paragraph("c", "第三条");
const base = draft(a, b, c);
test("S06 合并双向异块、插删与同一段的多段字符变动，保留身份", () => {
    const x = paragraph("x", "序言"),
        y = paragraph("y", "附记");
    const left = draft(x, a, paragraph("b", "我方与乙方核对版本"));
    const right = draft(
        paragraph("a", "开篇修正"),
        paragraph("b", "甲方与贵方仔细核对修订"),
        c,
        y,
    );
    const expected = draft(
        x,
        right.body.content[0],
        paragraph("b", "我方与贵方仔细核对版本"),
        y,
    );
    assert.deepEqual(mergeDraft(base, left, right), expected);
    assert.deepEqual(mergeDraft(base, right, left), expected);
});
test("S06 相同插入只出现一次，代理对不能被拆开", () => {
    const change = (s: string) => draft(paragraph("b", s));
    assert.deepEqual(
        mergeDraft(
            change("𠮷乙丙丁"),
            change("甲𠮷乙丙"),
            change("甲𠮷乙改丙丁"),
        ),
        change("甲𠮷乙改丙"),
    );
    assert.equal(
        mergeDraft(change("𠮷乙"), change("𠮸乙"), change("𠮹乙")),
        undefined,
    );
});
test("S06 同点插入、交叉、移位、改删、格式冲突不自动裁决", () => {
    const replace = (text: string) => draft(a, paragraph("b", text), c);
    const local = replace("甲方与乙方重新核对修订");
    const bold = {
        ...b,
        content: [{ ...b.content![0], marks: [{ type: "strong" }] }],
    };
    for (const remote of [
        replace("甲方与乙方先核对修订"),
        replace("甲方与乙查阅修订"),
        draft(b, a, c),
        draft(a, c),
        draft(a, bold, c),
    ])
        assert.equal(mergeDraft(base, local, remote), undefined);
    assert.equal(
        mergeDraft(
            base,
            draft(a, paragraph("x", "新"), b, c),
            draft(a, paragraph("y", "增"), b, c),
        ),
        undefined,
    );
});
test("S06 重复字不能把首字替换漂移成末尾新增；歧义删除保留两稿", () => {
    const text = (s: string) => draft(paragraph("a", s));
    assert.deepEqual(
        mergeDraft(text("甲乙"), text("乙乙"), text("甲丙")),
        text("乙丙"),
    );
    assert.deepEqual(
        mergeDraft(text("甲乙"), text("甲甲"), text("丙乙")),
        text("丙甲"),
    );
    assert.equal(
        mergeDraft(text("甲甲乙"), text("甲乙"), text("丙甲乙")),
        undefined,
    );
});
test("S06 拆分后的尾部追加随新块落位，横跨拆分点或尾段也被改写时保留两稿", () => {
    const base = draft(paragraph("a", "甲乙"));
    const split = draft(paragraph("a", "甲"), paragraph("b", "乙"));
    const appended = draft(paragraph("a", "甲乙丙"));
    const expected = draft(paragraph("a", "甲"), paragraph("b", "乙丙"));
    assert.deepEqual(mergeDraft(base, split, appended), expected);
    assert.deepEqual(mergeDraft(base, appended, split), expected);
    assert.equal(
        mergeDraft(base, split, draft(paragraph("a", "丙丁"))),
        undefined,
    );
    assert.equal(
        mergeDraft(
            base,
            draft(paragraph("a", "甲"), paragraph("b", "乙改")),
            appended,
        ),
        undefined,
    );
});
test("S06 拆段后改写首段不能错置远端追加", () => {
    const original = draft(paragraph("a", "甲乙"));
    const appended = draft(paragraph("a", "甲乙丙"));
    for (const head of ["甲新", "甲新稿"]) {
        const split = draft(paragraph("a", head), paragraph("b", "乙"));
        assert.equal(mergeDraft(original, split, appended), undefined);
        assert.equal(mergeDraft(original, appended, split), undefined);
    }
});

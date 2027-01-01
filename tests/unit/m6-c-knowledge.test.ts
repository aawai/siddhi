import assert from "node:assert/strict";
import test from "node:test";
import { publishTemplate } from "../../shared/knowledge.ts";
import { itemCommand } from "../../shared/items.ts";
import { containsExcerpt } from "../../src/knowledge/excerpts.ts";

test("S05 · 拦截嵌入的短标题和完整连续片段，不拦通用短语", () => {
    const blocks = ["对白与角色已经核对。密件编号是黄昏列车，外发时须移除。"];
    assert.equal(
        containsExcerpt("内部原稿", ["密件编号甲六"], ["请核对密件编号甲六"]),
        true,
    );
    assert.equal(
        containsExcerpt("内部原稿", ["甲", "核对"], ["请核对甲方的验收意见"]),
        false,
    );
    assert.equal(
        containsExcerpt("内部原稿", blocks, ["逐页核对内部原稿的对白"]),
        true,
    );
    assert.equal(
        containsExcerpt("内部原稿", blocks, [
            "复查：密件编号是黄昏列车；确保准确",
        ]),
        true,
    );
    assert.equal(
        containsExcerpt("内部原稿", blocks, ["核对对白与角色，附复验意见"]),
        false,
    );
});

test("S05 · 专业模板只能发布独立检查项，不携带权限、签署和正文", () => {
    const id = crypto.randomUUID();
    const rules = {
        kind: "novel",
        name: "小说改编",
        scope: "剧本与成片",
        exclusions: "",
        preserve: "人物动机",
        checks: ["核对台词修订波及的片段"],
    };
    const input = {
        operationId: id,
        revision: 1,
        previous: null,
        rules,
        independentRules: true,
    };
    for (const addition of [
        { quote: "手稿" },
        { authorId: id },
        { acceptorId: id },
        { verdict: "pass" },
        { private: false },
        { checks: [] },
        { checks: [" ", "核对"] },
        { checks: ["核对", " 核对"] },
        { checks: [{ body: "通过", required: false }] },
    ])
        assert.equal(
            publishTemplate.safeParse({
                ...input,
                rules: { ...rules, ...addition },
            }).success,
            false,
        );
    assert.equal(
        publishTemplate.safeParse({ ...input, independentRules: false })
            .success,
        false,
    );
    for (const kind of ["team", "novel", "comic", "software"])
        assert.equal(
            publishTemplate.safeParse({ ...input, rules: { ...rules, kind } })
                .success,
            true,
        );
});

test("S06 · 历史提案不增加来源字段，不能将模板回执伪装成已签约定", () => {
    const id = crypto.randomUUID();
    const proposal = {
        type: "propose",
        revision: 1,
        operationId: id,
        sourceRevision: null,
        acceptorId: id,
        assigneeId: id,
        scope: "",
        exclusions: "",
        preserve: "",
        conditions: [{ body: "核对补丁", required: true }],
    };
    assert.deepEqual(itemCommand.parse(proposal), proposal);
    for (const template of [
        { templateId: id },
        { templateId: id, version: 0 },
        { templateId: id, version: 1, status: "active" },
        { templateId: id, version: 1, source: "标题" },
    ])
        assert.equal(
            itemCommand.safeParse({ ...proposal, template }).success,
            false,
        );
});

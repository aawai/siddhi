import assert from "node:assert/strict";
import { test } from "node:test";
import { conditionInput, itemCommand } from "../../shared/items.ts";

test("S12 · 仅显式质量条件可预设例外，机器规则只匹配确切文件", () => {
    const condition = { body: "标题符合规范", required: true };
    const riskOwnerId = crypto.randomUUID();
    for (const category of [undefined, "permission", "isolation", "budget"])
        assert.equal(
            conditionInput.safeParse({ ...condition, category, riskOwnerId })
                .success,
            false,
        );
    const match = { path: "docs/说明.md", includes: ["  标题"], excludes: [] };
    const quality = { ...condition, category: "quality", riskOwnerId };
    assert.ok(conditionInput.safeParse(quality).success);
    assert.equal(
        conditionInput.safeParse({ ...quality, match }).success,
        false,
    );
    assert.deepEqual(
        conditionInput.parse({ ...condition, match }).match,
        match,
    );
    for (const patch of [
        ...["/a", "../a", "a/./b", "foo/", ".git/config", "*", "a\\b", " "].map(
            (path) => ({ path }),
        ),
        { includes: [] },
        { includes: ["\t"] },
        { excludes: ["x".repeat(1025)] },
    ])
        assert.equal(
            conditionInput.safeParse({
                ...condition,
                match: { ...match, ...patch },
            }).success,
            false,
        );
    assert.equal(
        itemCommand.safeParse({
            type: "verify",
            operationId: crypto.randomUUID(),
            revision: 1,
            candidateId: crypto.randomUUID(),
            conditionId: crypto.randomUUID(),
            conditionRevision: 1,
            verdict: "pass",
            body: "核对通过",
            delegatedRunId: crypto.randomUUID(),
        }).success,
        false,
    );
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { actionPlan } from "../../shared/execution.ts";
import {
    proposeMethod,
    reviewMethod,
    type Recommendation,
} from "../../shared/methods.ts";
import { compareCandidates } from "../../src/methods/directory.ts";

test("M6-02f · 排除项不能靠历史成功挤进可用项，未结算不会胜过零报价实付", () => {
    const unknown: Recommendation = {
        nodeId: crypto.randomUUID(),
        executor: "node",
        reason: null,
        online: true,
        useful: 0,
        rework: 0,
        failed: 0,
        negativeAttempts: 0,
        settlements: 0,
        settledMicros: null,
    };
    const zero = { ...unknown, settlements: 1, settledMicros: 0 };
    const reviewed = {
        ...unknown,
        useful: 1,
        settlements: 2,
        settledMicros: 5,
    };
    const cheap = { ...reviewed, settledMicros: 6, settlements: 3 };
    const failed = { ...reviewed, failed: 1, negativeAttempts: 1 };
    const disabled = { ...zero, useful: 9, reason: "凭据失效" };
    assert.deepEqual(
        [disabled, unknown, failed, zero, reviewed, cheap].sort(
            compareCandidates,
        ),
        [cheap, reviewed, zero, unknown, failed, disabled],
    );
});
test("M6-02f · 方法引用不接受内嵌授权或反馈代签", () => {
    const id = crypto.randomUUID();
    const ref = actionPlan.shape.method;
    assert.ok(ref.safeParse(undefined).success);
    assert.ok(!ref.safeParse({ id, version: 1, allowPaid: true }).success);
    const draft = {
        documentId: id,
        sourceRevision: 1,
        operationId: id,
        version: 1,
        capabilityId: id,
        scope: "文稿",
        instructions: "核对",
        contributorIds: [],
    };
    assert.ok(!proposeMethod.safeParse({ ...draft, approvedBy: id }).success);
    assert.ok(
        !proposeMethod.safeParse({ ...draft, contributorIds: [id, id] })
            .success,
    );
    assert.ok(
        !reviewMethod.safeParse({
            operationId: id,
            runId: id,
            revision: 1,
            verdict: "useful",
            evidence: "可用",
            signed: true,
        }).success,
    );
});

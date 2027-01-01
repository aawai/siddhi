import assert from "node:assert/strict";
import { test } from "node:test";
import { intersects, checkDelegation } from "../../src/execution/policy.ts";
import type { ActionPlan, Capability } from "../../shared/execution.ts";

test("AC2 并行只允许彼此独立的修订范围，禁止路径优先", () => {
    const tests = { allow: ["src/tests/"], deny: [] };
    assert.equal(intersects(tests, { allow: ["src/"], deny: [] }), true);
    assert.equal(
        intersects(tests, { allow: ["src/"], deny: ["src/tests/"] }),
        false,
    );
    assert.equal(
        intersects(tests, { allow: ["src/tests.spec.ts"], deny: [] }),
        false,
    );
    assert.equal(
        intersects(tests, { allow: ["src/tests/save.ts"], deny: [] }),
        true,
    );
    assert.equal(
        intersects({ allow: [], deny: [] }, { allow: [], deny: [] }),
        true,
    );
});

test("节点自报免费或严格隔离不能开启模型、工具或托管", () => {
    const limits = {
        budgetMicros: 0,
        maxCalls: 0,
        maxParallel: 1,
        maxSeconds: 600,
        retries: 1,
    };
    const cap: Capability = {
        key: "docs",
        version: 1,
        name: "保存规范",
        inputs: ["text"],
        outputs: ["text"],
        permissions: ["read", "submit"],
        prerequisites: [],
        executors: ["external", "omp"],
        estimateMicros: 0,
        limits,
        interruptible: true,
        reversible: false,
        checkpoint: "none",
        unit: "document",
        dependencies: [],
        verification: "人工复核",
        preview: "text",
        metering: "free",
        lookup: "byOperation",
    };
    const plan: ActionPlan = {
        operationId: crypto.randomUUID(),
        revision: 1,
        agreementId: crypto.randomUUID(),
        capability: { key: "docs", version: 1 },
        title: "核对保存",
        task: "写 AC2",
        dependsOn: [],
        materials: [],
        executor: "external",
        nodeId: crypto.randomUUID(),
        mode: 0,
        control: "manual",
        shadow: false,
        model: null,
        limits,
        paths: { allow: [], deny: [] },
        stop: "不确定则停止",
    };
    checkDelegation(plan, cap);
    for (const change of [
        { mode: 1 },
        { executor: "omp" as const },
        { control: "strict" as const },
        { limits: { ...limits, budgetMicros: 1 } },
    ])
        assert.throws(() => checkDelegation({ ...plan, ...change }, cap));
    for (const permission of ["model", "tool"] as const)
        assert.throws(() =>
            checkDelegation(plan, {
                ...cap,
                permissions: [...cap.permissions, permission],
            }),
        );
});

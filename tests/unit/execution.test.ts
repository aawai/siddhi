import assert from "node:assert/strict";
import { test } from "node:test";
import {
    capability,
    claim,
    restrictedTools,
    executionSchemas,
    runEvent,
    runCommand,
    pathRule,
} from "../../shared/execution.ts";
import { sourceRevision } from "../../shared/git.ts";
import {
    originGrant,
    providerChange,
    providerView,
} from "../../shared/providers.ts";
import { approvalBounds } from "../../shared/metering.ts";
import { canHostPatch, softwareCapability } from "../../shared/hosted.ts";

test("S08 · 零预算托管不能排队等待一项必然超额的能力", () => {
    const paid = capability.parse({
        ...softwareCapability,
        estimateMicros: 1,
        limits: { ...softwareCapability.limits, budgetMicros: 1 },
    });
    assert.equal(canHostPatch(paid), false);
    assert.equal(canHostPatch(softwareCapability), true);
});

const id = "01988888-aabb-7000-8000-000000000001";
test("S08 · 写入批准不能从带空白的答复推断", () => {
    const answer = {
        operationId: id,
        type: "answer",
        revision: 3,
        reason: "批准",
    };
    assert.equal(runCommand.parse(answer).reason, "批准");
    for (const reason of [" 批准", "批准\n", "批准 "])
        assert.equal(
            runCommand.safeParse({ ...answer, reason }).success,
            false,
        );
});
const lease = {
    actionId: id,
    itemId: id,
    agreementId: id,
    runId: id,
    generation: 1,
    authGeneration: 1,
};

test("S08/S09: immutable capability, nonzero ordered events and no signature escalation", () => {
    const input = {
        key: "team.translate",
        version: 2,
        name: "翻译",
        inputs: ["draft"],
        outputs: ["text"],
        permissions: ["read", "submit"],
        prerequisites: ["已提供源文"],
        executors: ["node"],
        estimateMicros: 50,
        limits: {
            budgetMicros: 100,
            maxCalls: 1,
            maxSeconds: 60,
            maxParallel: 1,
            retries: 0,
        },
        interruptible: true,
        reversible: false,
        checkpoint: "snapshot",
        unit: "block",
        dependencies: ["draft"],
        verification: "对照修订",
        preview: "text",
        metering: "gateway",
        lookup: "manual",
    };
    assert.equal(capability.parse(input).unit, "block");
    for (const change of [
        { estimateMicros: 101 },
        { metering: "free" },
        { permissions: ["approve"] },
        { version: 0 },
    ])
        assert.ok(!capability.safeParse({ ...input, ...change }).success);
    const event = {
        ...lease,
        eventId: id,
        sequence: 1,
        type: "ask",
        body: "请确认译文范围",
    };
    assert.equal(runEvent.parse(event).type, "ask");
    for (const change of [
        { type: "accept" },
        { sequence: 0 },
        { generation: 0 },
        { actorId: id },
    ])
        assert.ok(!runEvent.safeParse({ ...event, ...change }).success);
    const request = {
        operationId: id,
        actionId: id,
        runId: id,
        generation: 1,
        authGeneration: 1,
    };
    assert.ok(claim.safeParse(request).success);
    assert.ok(!claim.safeParse({ operationId: id, actionId: id }).success);
    assert.ok(
        restrictedTools.get_receipt.safeParse({ operationId: id }).success,
    );
    assert.ok(restrictedTools.get_receipt.safeParse({ eventId: id }).success);
    assert.ok(
        !restrictedTools.get_receipt.safeParse({ operationId: id, eventId: id })
            .success,
    );
    const implementations = Array.from({ length: 101 }, (_, i) => ({
        decisionId:
            "01988888-aabb-7000-8000-" + String(i + 1).padStart(12, "0"),
        change: "采用",
        evidence: "见修订",
    }));
    assert.ok(
        runEvent.safeParse({
            ...event,
            type: "submit",
            attachmentIds: [],
            implementations,
        }).success,
    );
    const schemas = executionSchemas();
    assert.equal(schemas.claim_action.additionalProperties, false);
    assert.ok(!("accept" in schemas));
    assert.ok(
        schemas.send_event.anyOf?.length || schemas.send_event.oneOf?.length,
    );
});

test("S07: only one candidate source at a time, paths are explicit and relative", () => {
    for (const path of ["src/", "src/变更.ts", "README.md"])
        assert.ok(pathRule.safeParse(path).success);
    for (const path of [
        "../private",
        "/root",
        "a/../b",
        "a//b",
        "a\\b",
        "src/*",
        "\u0000",
    ])
        assert.ok(!pathRule.safeParse(path).success);
    const request = {
        revision: 2,
        operationId: id,
        checkoutId: id,
        baseline: "0".repeat(40),
        commit: "1".repeat(40),
    };
    assert.ok(sourceRevision.safeParse(request).success);
    assert.ok(
        !sourceRevision.safeParse({ ...request, patch: "competing input" })
            .success,
    );
    assert.ok(
        !sourceRevision.safeParse({ ...request, commit: "main" }).success,
    );
});

test("S10: forbid embedded credentials, query, fragment, wildcard grants and credentials in read DTOs", () => {
    const write = {
        operationId: id,
        providerId: null,
        name: "验证上游",
        protocol: "openai",
        revision: 0,
        enabled: false,
        baseUrl: "http://localhost:4000/v1",
        key: "example",
    };
    assert.ok(providerChange.safeParse(write).success);
    for (const baseUrl of [
        "http://u:p@example.org",
        "https://@example.org",
        " https://example.org",
        "https://example.org/ ",
        "http://127.1/v1",
        "http://0x7f000001/v1",
        "http://0177.0.0.1/v1",
        "http://2130706433:8080/v1",
        "http:///example.org",
        "https://example.org/?",
        "http://example.org/#",
        "http://example.org/v1?key=x",
        "https://example.org/v1//api",
        "https://example.org/v1/../api",
        "https://example.org/v1/%2fapi",
        "https://example.org:0/v1",
        "https://example.org:00080/v1",
        "file:///x",
    ])
        assert.ok(!providerChange.safeParse({ ...write, baseUrl }).success);
    const grant = {
        operationId: id,
        origin: "http://localhost:4000",
        kind: "loopback",
        purpose: "catalog",
        allow: true,
        plaintext: true,
    };
    assert.ok(originGrant.safeParse(grant).success);
    assert.equal(
        originGrant.parse({ ...grant, purpose: "probe" }).purpose,
        "probe",
    );
    for (const origin of ["https://*.example.org", "http://localhost:4000/v1"])
        assert.ok(!originGrant.safeParse({ ...grant, origin }).success);
    const view = {
        id,
        name: write.name,
        protocol: write.protocol,
        revision: 1,
        enabled: true,
        baseUrl: write.baseUrl,
        credential: "configured",
        lastRefresh: null,
        lastError: null,
    };
    assert.ok(providerView.safeParse(view).success);
    assert.ok(!providerView.safeParse({ ...view, key: write.key }).success);
    const approval = {
        ...lease,
        action: "push",
        target: "refs/heads/repair",
        version: "0".repeat(64),
        params: "1".repeat(64),
        maxMicros: 0,
        expiresAt: "2030-01-01T00:00:00Z",
    };
    assert.ok(approvalBounds.safeParse(approval).success);
    assert.ok(
        !approvalBounds.safeParse({ ...approval, authGeneration: undefined })
            .success,
    );
});

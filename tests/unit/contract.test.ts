import assert from "node:assert/strict";
import { test } from "node:test";
import { body, source } from "../../shared/documents.ts";
import { itemCommand, createItem } from "../../shared/items.ts";
import { canCommand } from "../../shared/transitions.ts";

test("untrusted user identity, direct status assignment, empty returns and ambiguous document anchors are rejected", () => {
    const id = "01988888-aabb-7000-8000-000000000001";
    const create = {
        workspaceId: id,
        projectId: null,
        operationId: id,
        title: "修正错字",
    };
    assert.equal(createItem.parse(create).title, "修正错字");
    assert.equal(
        createItem.safeParse({ ...create, ownerId: id }).success,
        false,
    );
    const op = { operationId: id, revision: 1 };
    assert.equal(
        itemCommand.safeParse({ ...op, type: "complete", status: "done" })
            .success,
        false,
    );
    assert.equal(
        itemCommand.safeParse({ ...op, type: "accept" }).success,
        false,
    );
    const baseline = {
        roundId: id,
        candidateId: id,
        agreementId: id,
        evidence: [],
    };
    assert.equal(
        itemCommand.safeParse({ ...op, type: "return", baseline, reason: "  " })
            .success,
        false,
    );
    assert.equal(
        itemCommand.safeParse({
            ...op,
            type: "return",
            baseline,
            reason: "补充 AC2",
        }).success,
        true,
    );
    assert.equal(canCommand("review", "accept"), true);
    assert.equal(canCommand("done", "accept"), false);
    assert.equal(canCommand("cancelled", "submit"), false);
    assert.equal(canCommand("pending", "accept"), false);
    const block = {
        type: "paragraph",
        attrs: { blockId: id },
        content: [{ type: "text", text: "正文" }],
    };
    assert.equal(
        body.safeParse({
            type: "doc",
            content: [
                block,
                { ...block, attrs: { blockId: id.toUpperCase() } },
            ],
        }).success,
        false,
    );
    assert.equal(
        body.safeParse({ type: "doc", content: [block] }).success,
        true,
    );
    assert.equal(
        source.safeParse({
            documentId: id,
            revision: 1,
            blockId: id,
            start: 2,
            end: 3,
            quote: "正文",
        }).success,
        false,
    );
});

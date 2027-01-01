import assert from "node:assert/strict";
import { test } from "node:test";
import type { DocumentDetail } from "../../shared/documents.ts";
import { searchResponse } from "../../shared/search.ts";
import { rebuildMissing } from "../../src/search/index.ts";
import { database } from "../support/database.ts";
import { selection } from "../support/delivery.ts";
import { threePeople, rejected } from "../support/identity.ts";

function body(text: string, blockId = crypto.randomUUID()) {
    return {
        type: "doc",
        content: [
            {
                type: "paragraph",
                attrs: { blockId },
                content: [{ type: "text", text }],
            },
        ],
    };
}
function lookup(workspaceId: string) {
    return async (
        actor: { read(path: string): Promise<unknown> },
        q: string,
        page = "",
    ) =>
        searchResponse.parse(
            await actor.read(
                `/workspaces/${workspaceId}/search?q=${encodeURIComponent(q)}${page}`,
            ),
        );
}
const none = { count: 0, hits: [] };

test("S19: oversized Unicode block spans GIN rows but returns one exact UTF-16 jump; saves retire old hits", async (t) => {
    const db = await database(t);
    const { a, b, scope, workspaceId } = await threePeople(t, db);
    const search = lookup(workspaceId);
    const blockId = crypto.randomUUID();
    const unique = Array.from({ length: 60000 }, (_, n) =>
        String.fromCodePoint(0x20000 + n),
    ).join("");
    const text =
        "前".repeat(4095) +
        "边界API混排" +
        unique +
        "x".repeat(6000) +
        "终点v42·核销，核销。a'b\\c";
    const { id } = await a.write("/documents", {
        ...scope,
        title: "大型文档",
        body: body(text, blockId),
        operationId: crypto.randomUUID(),
    });
    const rows = await db.pool.query(
        "select part from search_entries where document_id=$1 and block_id=$2",
        [id, blockId],
    );
    assert.ok(rows.rows.length > 1);
    for (const needle of [
        "边界API混排",
        "API混排",
        unique.slice(-4),
        "销",
        "核销",
        "终点v42",
        "a'b\\c",
    ]) {
        const { count, hits } = await search(b, needle.toLowerCase());
        assert.equal(count, 1);
        const hit = hits[0];
        assert.equal(hit.id, id);
        assert.equal(hit.blockId, blockId);
        assert.equal(hit.start, text.indexOf(needle));
        assert.equal(hit.end, text.indexOf(needle) + needle.length);
        assert.ok(hit.excerpt.includes(needle));
        assert.ok(hit.excerpt.length < 300);
    }
    assert.deepEqual(await search(b, "核销。核销"), none);
    const path = "/documents/" + id;
    const { revision, digest } = await a.read<DocumentDetail>(path);
    await a.write(path, {
        base: { revision, digest },
        title: "改版标题",
        body: body("新版内容", blockId),
        operationId: crypto.randomUUID(),
    });
    assert.deepEqual(await search(b, "核销"), none);
    assert.deepEqual(await search(b, "大型文档"), none);
    assert.equal((await search(b, "新版")).hits[0].revision, 2);
    assert.equal((await search(b, "改版")).hits[0].blockId, null);
    await rejected(
        await a.send(`/workspaces/${workspaceId}/search?q=%00`),
        400,
        "INVALID_INPUT",
    );
});

test("S05/S19: current decisions, stable paging, boot rebuild and revocations filter every hit before counting", async (t) => {
    const db = await database(t);
    const people = await threePeople(t, db);
    const { a, b, c, scope, projectId, workspaceId, executorId } = people;
    const search = lookup(workspaceId);
    const flow = await selection(people, "私有接力任务");
    const answer = {
        type: "answer" as const,
        questionId: flow.questionId,
        body: "未经确认的建议",
    };
    await flow.send(b, answer);
    await flow.send(a, { ...flow.decision(), body: "原定接力" });
    assert.equal((await search(b, "原定")).hits[0].kind, "decision");
    await flow.send(b, answer);
    const changed = await flow.send(a, {
        ...flow.decision(),
        body: "最终接力",
    });
    const decisionId = changed.questions[0].decisions.at(-1)!.id;
    assert.deepEqual(await search(b, "未经确认"), none);
    assert.deepEqual(await search(b, "原定"), none);
    const direct = { ...scope, projectId: null };
    const publicItem = await b.write("/items", {
        ...direct,
        title: "公开事项",
        description: "安排接力",
        operationId: crypto.randomUUID(),
    });
    await b.write("/documents", {
        ...direct,
        private: true,
        title: "私人笔记",
        body: body("接力"),
        operationId: crypto.randomUUID(),
    });
    await b.write("/items", {
        ...direct,
        private: true,
        title: "接力草案",
        operationId: crypto.randomUUID(),
    });
    const visible = await search(a, "接力");
    assert.equal(visible.count, 3);
    assert.equal(visible.hits[0].id, flow.id);
    assert.equal(visible.hits[0].kind, "item");
    assert.equal(
        visible.hits.find((h) => h.kind === "decision")?.decisionId,
        decisionId,
    );
    assert.equal((await search(b, "接力")).count, 5);
    for (let i = 0; i <= 3; i++) {
        assert.deepEqual(await search(a, "接力", `&offset=${i}&limit=1`), {
            count: 3,
            hits: visible.hits.slice(i, i + 1),
        });
    }
    const shared = await search(c, "接力");
    assert.equal(shared.count, 1);
    assert.equal(shared.hits[0].id, publicItem.id);
    await db.pool.query("delete from search_entries");
    await rebuildMissing(db.pool);
    await rebuildMissing(db.pool);
    assert.deepEqual(await search(a, "接力"), visible);
    assert.equal(
        (await search(b, "保存超时")).hits[0].blockId,
        flow.source.blockId,
    );
    await a.write(`/projects/${projectId}/access`, {
        userId: executorId,
        grant: false,
    });
    assert.deepEqual(await search(b, "最终"), none);
    assert.deepEqual(await search(b, "保存超时"), none);
    assert.equal((await search(b, "接力")).count, 3);
    await db.pool.query("update projects set archived_at=now() where id=$1", [
        projectId,
    ]);
    assert.deepEqual(await search(a, "接力"), shared);
    // A member who owns unfinished shared work must hand it off first.
    await b.write("/items/" + publicItem.id + "/transfer-owner", {
        operationId: crypto.randomUUID(),
        revision: 1,
        toId: people.actorId,
        progress: "已完成范围核对",
        blockers: "",
        next: "核对工作记录",
    });
    await a.write(`/workspaces/${workspaceId}/disable`, { userId: executorId });
    await rejected(
        await b.send(`/workspaces/${workspaceId}/search?q=x`),
        401,
        "SIGN_IN_REQUIRED",
    );
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { body, type DocumentDetail } from "../../shared/documents.ts";
import { sealDraft } from "../../web/src/documents/draft-crypto.ts";
import {
    branch,
    decode,
    namespace,
    rebase,
    type Scope,
} from "../../web/src/documents/drafts.ts";
import { uuid } from "../../web/src/uuid.ts";

const block = (blockId: string) => ({
    type: "paragraph",
    attrs: { blockId },
    content: [{ type: "text", text: "重复段落" }],
});
const scope: Scope = {
    epoch: "install:epoch",
    userId: uuid(),
    workspaceId: uuid(),
    projectId: uuid(),
    documentId: uuid(),
};

test("恢复历史重复段落跟随仍在用的块，不复用退役块也不按位置重新匹配", () => {
    const retired = uuid(),
        kept = uuid(),
        other = uuid();
    const head: DocumentDetail = {
        id: scope.documentId!,
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        title: "新版",
        private: true,
        authorId: scope.userId,
        updatedAt: new Date().toISOString(),
        revision: 2,
        digest: "b".repeat(64),
        versions: [],
        body: { type: "doc", content: [block(kept), block(other)] },
    };
    const old = {
        ...head,
        title: "旧版",
        body: { type: "doc" as const, content: [block(retired), block(kept)] },
    };
    const restored = rebase(old, head);
    const first = restored.body.content[0]!;
    assert.ok(![retired, kept, other].includes(first.attrs.blockId));
    assert.deepEqual(first.content, old.body.content[0]!.content);
    assert.deepEqual(restored.body.content[1], block(kept));
    assert.equal(old.body.content[0]!.attrs.blockId, retired);
});

test("超过提交上限的粘贴仍能从加密草稿取回并编辑，重复块编号仍拒绝", async () => {
    const key = "a1".repeat(32);
    const content = Array.from({ length: 10001 }, () => block(uuid()));
    const entry = branch(
        { scope, key },
        uuid(),
        {
            title: "待删减",
            private: false,
            body: { type: "doc", content },
        },
        null,
    );
    assert.equal(body.safeParse(entry.draft.body).success, false);
    async function reopen() {
        return decode(
            {
                scope: entry.scope,
                writer: entry.writer,
                stamp: entry.stamp,
                cipher: await sealDraft(key, JSON.stringify(entry)),
            },
            key,
        );
    }
    assert.deepEqual((await reopen()).draft.body, entry.draft.body);
    content.splice(1, content.length - 1, content[0]!);
    await assert.rejects(reopen(), /块标识不能重复/);
});

test("密封草稿拒绝跨代次、身份、范围、操作分支及旧戳移植", async () => {
    const key = "a1".repeat(32);
    const draft = branch(
        { scope, key },
        uuid(),
        {
            private: true,
            title: "加密草稿",
            body: { type: "doc", content: [block(uuid())] },
        },
        { revision: 2, digest: "a".repeat(64) },
        { operationId: uuid(), later: true },
    );
    const row = {
        writer: draft.writer,
        stamp: draft.stamp,
        scope: draft.scope,
        cipher: await sealDraft(key, JSON.stringify(draft)),
    };
    assert.deepEqual(await decode(row, key), draft);
    for (const change of [
        { epoch: "install:next" },
        { userId: uuid() },
        { workspaceId: uuid() },
        { projectId: null },
        { documentId: uuid() },
        { documentId: undefined },
    ]) {
        await assert.rejects(
            decode({ ...row, scope: namespace({ ...scope, ...change }) }, key),
        );
    }
    await assert.rejects(decode({ ...row, writer: uuid() }, key));
    await assert.rejects(decode({ ...row, stamp: uuid() }, key));
    await assert.rejects(decode(row, "2b".repeat(32)));
});

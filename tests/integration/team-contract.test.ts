import assert from "node:assert/strict";
import { test } from "node:test";
import { database } from "../support/database.ts";
import { attachmentStart, chunkOffset } from "../../shared/attachments.ts";
import {
    handoffRequest,
    dependency,
    legacyEntry,
    notificationCursor,
} from "../../shared/team.ts";

test("协作命令不接受额外授权、伪造游标或没有唯一目标的分片", () => {
    const itemId = crypto.randomUUID();
    const operationId = crypto.randomUUID();
    const attachment = {
        operationId,
        itemId,
        name: "原图.jpg",
        bytes: 500 * 1024 ** 2,
        mime: "image/jpeg",
    };
    assert.equal(attachmentStart.parse(attachment).itemId, itemId);
    assert.equal(
        attachmentStart.safeParse({ ...attachment, documentId: itemId })
            .success,
        false,
    );
    assert.equal(
        attachmentStart.safeParse({ ...attachment, name: "../other" }).success,
        false,
    );
    assert.equal(chunkOffset.safeParse("01").success, false);
    assert.equal(chunkOffset.parse("524288000"), 524288000);
    assert.equal(notificationCursor.safeParse("-1").success, false);
    assert.equal(
        notificationCursor.safeParse("9223372036854775808").success,
        false,
    );
    const link = {
        operationId,
        revision: 1,
        targetId: itemId,
        relation: "requires",
        required: true,
    };
    assert.equal(
        dependency.safeParse({ ...link, relation: "approved" }).success,
        false,
    );
    const transfer = {
        operationId,
        revision: 1,
        toId: itemId,
        progress: "分支已建",
        blockers: "等待确认",
        next: "提交差异",
    };
    assert.equal(handoffRequest.parse(transfer).next, "提交差异");
    assert.equal(
        handoffRequest.safeParse({ ...transfer, grant: true }).success,
        false,
    );
    const old = {
        externalId: "AC2",
        snapshot: "保留编辑",
        digest: "a".repeat(64),
        state: "withdrawn",
        evidence: [],
    };
    assert.equal(legacyEntry.parse(old).state, "withdrawn");
    assert.equal(
        legacyEntry.safeParse({ ...old, signerId: itemId }).success,
        false,
    );
});

test("协作数据禁止跨空间连边、错配交接对象、越界续传和伪造条件来源", async (t) => {
    const { pool } = await database(t);
    const insert = async (sql: string, values: unknown[] = []) =>
        (await pool.query<{ id: string }>(sql + " returning id", values))
            .rows[0].id;
    const owner = await insert(
        "insert into accounts(handle,password_hash) values('owner','unused')",
    );
    const recipient = await insert(
        "insert into accounts(handle,password_hash) values('user','unused')",
    );
    const first = await insert("insert into workspaces(name) values('甲')");
    const second = await insert("insert into workspaces(name) values('乙')");
    await pool.query(
        "insert into members values ($1,$3,'owner',true),($2,$3,'owner',true),($2,$4,'member',true)",
        [first, second, owner, recipient],
    );
    const addItem = (workspace: string) =>
        insert(
            "insert into items(workspace_id,owner_id,title,kind) values($1,$2,'AC2','standard')",
            [workspace, owner],
        );
    const source = await addItem(first);
    const target = await addItem(second);
    const edge = (id: string) =>
        pool.query(
            "insert into item_edges(workspace_id,item_id,target_id,relation,required,author_id) values($1,$2,$3,'child',true,$4)",
            [first, source, id, owner],
        );
    await assert.rejects(edge(source), { code: "23514" });
    await assert.rejects(edge(target), { code: "23503" });
    await assert.rejects(
        pool.query(
            "insert into handoffs(workspace_id,item_id,from_id,to_id,issuer_id,item_revision,progress,blockers,next_step) values($1,$2,$3,$4,$3,1,'已做','','提交')",
            [first, source, owner, recipient],
        ),
        { code: "23503" },
    );
    await assert.rejects(
        pool.query(
            "insert into attachments(workspace_id,item_id,owner_id,name,mime,bytes,received,generation) values($1,$2,$3,'save.png','image/png',30,31,1)",
            [first, source, owner],
        ),
        { code: "23514" },
    );
    await assert.rejects(
        pool.query(
            "insert into clauses(workspace_id,document_id,revision,block_id,decider_id,author_id) values ($1,$2,1,$3,$4,$4)",
            [first, crypto.randomUUID(), crypto.randomUUID(), owner],
        ),
        { code: "23503" },
    );
    await pool.query(
        "insert into storage_objects(digest,bytes) values(repeat('a',64),31)",
    );
    await assert.rejects(
        pool.query(
            "insert into attachments(workspace_id,item_id,owner_id,name,mime,bytes,received,digest,generation,completed_at) values($1,$2,$3,'save.png','image/png',30,30,repeat('a',64),1,now())",
            [first, source, owner],
        ),
        { code: "23503" },
    );
});

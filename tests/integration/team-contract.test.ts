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
    for (const value of ["-1", "abc", " ", "1.1", "00"])
        assert.equal(notificationCursor.safeParse(value).success, false);
    assert.equal(
        notificationCursor.parse("9223372036854775807"),
        "9223372036854775807",
    );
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
    const snapshot = "    example\n";
    assert.equal(legacyEntry.parse({ ...old, snapshot }).snapshot, snapshot);
    assert.equal(
        legacyEntry.safeParse({ ...old, snapshot: "  " }).success,
        false,
    );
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
    await pool.query("insert into members values($1,$2,'member',true)", [
        first,
        recipient,
    ]);
    const question = await insert(
        "insert into questions(workspace_id,item_id,author_id,respondent_id,body,blocking) values($1,$2,$3,$3,'问题',true)",
        [first, source, owner],
    );
    const decision = await insert(
        "insert into decisions(workspace_id,question_id,body,author_id) values($1,$2,'决定',$3)",
        [first, question, owner],
    );
    const entry = (workspace: string, item: string) =>
        pool.query(
            "insert into search_entries(workspace_id,item_id,question_id,decision_id,revision,part,plain_text,terms) values($1,$2,$3,$4,1,0,'决定','决定')",
            [workspace, item, question, decision],
        );
    await assert.rejects(entry(second, target), { code: "23503" });
    await assert.rejects(entry(first, await addItem(first)), { code: "23503" });
    await entry(first, source);
    const documentId = (
        await pool.query<{ id: string }>(
            `with doc as (
        insert into documents(workspace_id,author_id,revision) values($1,$2,2) returning id
    ), rev as (insert into document_revisions(workspace_id,document_id,revision,title,body,digest,author_id)
        select $1,id,n,'文档','{"type":"doc"}','abc',$2 from doc cross join generate_series(1,2) n)
        select id from doc`,
            [first, owner],
        )
    ).rows[0].id;
    const block = crypto.randomUUID();
    await pool.query(
        "insert into document_blocks values ($1,1,$2,0,'旧'),($1,2,$2,0,'新')",
        [documentId, block],
    );
    const clause = await insert(
        "insert into clauses(workspace_id,document_id,revision,block_id,decider_id,author_id) values ($1,$2,1,$3,$4,$5)",
        [first, documentId, block, owner, recipient],
    );
    const agreement = await insert(
        "insert into agreements(workspace_id,item_id,version,status,snapshot,acceptor_id,author_id) values ($1,$2,1,'active','{}',$3,$3)",
        [first, source, owner],
    );
    const condition = await insert(
        "insert into conditions(agreement_id,ordinal,body) values ($1,0,'AC2')",
        [agreement],
    );
    await pool.query("insert into condition_clauses values ($1,$2,$3,$4,$5)", [
        first,
        source,
        agreement,
        condition,
        clause,
    ]);
    const assess = (decider: string) =>
        pool.query(
            "insert into clause_assessments(workspace_id,item_id,agreement_id,condition_id,clause_id,document_id,old_revision,new_revision,applicant_id,decider_id,difference,reason) values ($1,$2,$3,$4,$5,$6,1,2,$7,$8,'{}','复核')",
            [
                first,
                source,
                agreement,
                condition,
                clause,
                documentId,
                recipient,
                decider,
            ],
        );
    await assert.rejects(assess(recipient), { code: "23503" });
    await assess(owner);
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

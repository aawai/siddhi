import assert from "node:assert/strict";
import { test } from "node:test";
import { database } from "../support/database.ts";
import { applyOnce, transaction, type Action } from "../../src/write.ts";

test("manual schema: workspace binding, revision integrity, concurrency and business/receipt rollback", async (t) => {
    const { pool } = await database(t);
    const insert = async (sql: string, params: unknown[] = []) =>
        (await pool.query<{ id: string }>(sql + " returning id", params))
            .rows[0].id;
    const actorId = await insert(
        "insert into accounts(handle,password_hash) values ('contract','unused')",
    );
    const workspaceId = await insert(
        "insert into workspaces(name) values('first')",
    );
    const second = await insert("insert into workspaces(name) values('other')");
    await pool.query(
        "insert into members(workspace_id,user_id,role) values($1,$2,'owner'),($3,$2,'owner')",
        [workspaceId, actorId, second],
    );
    const project = await insert(
        "insert into projects(name,workspace_id,owner_id,private) values('external',$1,$2,true)",
        [second, actorId],
    );
    await assert.rejects(
        pool.query(
            "insert into items(workspace_id,owner_id,project_id,title,kind) values($1,$2,$3,'cross','quick')",
            [workspaceId, actorId, project],
        ),
        { code: "23503" },
    );
    await assert.rejects(
        pool.query(
            "insert into documents(workspace_id,author_id) values($1,$2)",
            [workspaceId, actorId],
        ),
        { code: "23503" },
    );
    for (const data of [{}, { type: null }]) {
        await assert.rejects(
            transaction(pool, async (client) => {
                const { rows } = await client.query(
                    "insert into documents(workspace_id,author_id) values($1,$2) returning id",
                    [workspaceId, actorId],
                );
                await client.query(
                    "insert into document_revisions(workspace_id,document_id,revision,author_id,body,title,digest) values ($1,$2,1,$3,$4,'invalid','x')",
                    [workspaceId, rows[0].id, actorId, data],
                );
            }),
            { code: "23514" },
        );
    }
    await assert.rejects(
        transaction(pool, async (client) => {
            await client.query(
                "insert into workspaces(name) values('must roll back')",
            );
            await assert.rejects(client.query("select 1/0"), { code: "22012" });
            return "not committed";
        }),
        /TRANSACTION_ABORTED/,
    );
    assert.equal(
        (await pool.query("select from workspaces where name='must roll back'"))
            .rowCount,
        0,
    );
    const action: Action = {
        workspaceId,
        actorId,
        operationId: crypto.randomUUID(),
        command: "item.create",
    };
    const submit = (
        title: string,
        interrupt = false,
        operationId = action.operationId,
    ) =>
        transaction(pool, async (client) => {
            const receipt = await applyOnce(
                client,
                { ...action, operationId },
                { title },
                async (resource) => {
                    const current = await client.query(
                        "select id from items where id=$1 and owner_id=$2",
                        [resource, actorId],
                    );
                    assert.equal(current.rowCount, 1);
                },
                async () => {
                    const item = await client.query(
                        "insert into items(workspace_id,owner_id,title,kind) values($1,$2,$3,'quick') returning id, revision",
                        [workspaceId, actorId, title],
                    );
                    return item.rows[0];
                },
            );
            if (interrupt) throw new Error("before commit");
            return receipt;
        });
    const counts = async () =>
        (
            await pool.query(
                "select (select count(*)::int from items) as items,(select count(*)::int from audit) as audit,(select count(*)::int from outbox) as outbox,(select count(*)::int from receipts) as receipts",
            )
        ).rows[0];
    await assert.rejects(submit("draft", true), /before commit/);
    assert.deepEqual(await counts(), {
        items: 0,
        audit: 0,
        outbox: 0,
        receipts: 0,
    });
    const [one, two] = await Promise.all([
        submit("real"),
        submit("real", false, action.operationId.toUpperCase()),
    ]);
    assert.deepEqual(one, two);
    assert.deepEqual(await submit("real"), one);
    await assert.rejects(submit("changed"), {
        code: "IDEMPOTENCY_CONFLICT",
        status: 409,
    });
    assert.deepEqual(await counts(), {
        items: 1,
        audit: 1,
        outbox: 1,
        receipts: 1,
    });
    const agreement = await insert(
        "insert into agreements(workspace_id,item_id,version,status,snapshot,author_id,acceptor_id) values($1,$2,1,'active','{}',$3,$3)",
        [workspaceId, one.id, actorId],
    );
    const condition = await insert(
        "insert into conditions(agreement_id,ordinal,body) values($1,0,'must hold')",
        [agreement],
    );
    const candidate = await insert(
        "insert into candidates(workspace_id,item_id,agreement_id,version,author_id,body,digest,status) values($1,$2,$3,1,$4,'V1','hash','submitted')",
        [workspaceId, one.id, agreement, actorId],
    );
    await assert.rejects(
        pool.query(
            "insert into evidence(workspace_id,item_id,agreement_id,candidate_id,condition_id,condition_revision,author_id,verdict,body) values($1,$2,$3,$4,$5,2,$6,'pass','wrong revision')",
            [workspaceId, one.id, agreement, candidate, condition, actorId],
        ),
        { code: "23503" },
    );
    const round = await insert(
        "insert into review_rounds(item_id,agreement_id,candidate_id,status) values($1,$2,$3,'pending')",
        [one.id, agreement, candidate],
    );
    const sign = () =>
        pool.query(
            "insert into signatures(workspace_id,item_id,round_id,signer_id,verdict) values($1,$2,$3,$4,'accepted')",
            [workspaceId, one.id, round, actorId],
        );
    const outcomes = await Promise.allSettled([sign(), sign()]);
    assert.equal(outcomes.filter((o) => o.status === "fulfilled").length, 1);
    assert.equal(
        outcomes.find((o) => o.status === "rejected")?.reason.code,
        "23505",
    );
});

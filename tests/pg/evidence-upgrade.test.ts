import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import type { PoolClient } from "pg";
import { baseline } from "../support/delivery.ts";
import { commandItem } from "../../src/items/commands.ts";
import { detail } from "../../src/items/store.ts";
import { database } from "../support/database.ts";

async function seed(
    client: PoolClient,
    actor: string,
    space: string,
    mode: "evidence" | "submitted" | "pending",
) {
    const item = crypto.randomUUID(),
        agreement = crypto.randomUUID(),
        condition = crypto.randomUUID(),
        candidate = crypto.randomUUID();
    async function recordPass(id: string) {
        const proof = crypto.randomUUID();
        await client.query(
            "insert into evidence(id,workspace_id,item_id,agreement_id,candidate_id,condition_id,condition_revision,author_id,verdict,body) values($1,$2,$3,$4,$5,$6,1,$7,'pass','初次通过')",
            [proof, space, item, agreement, id, condition, actor],
        );
        return proof;
    }
    async function recordRound(id: string, status: "returned" | "pending") {
        const round = crypto.randomUUID();
        const proof = await recordPass(id);
        await client.query(
            "insert into review_rounds(id,item_id,agreement_id,candidate_id,status) values($1,$2,$3,$4,$5)",
            [round, item, agreement, id, status],
        );
        await client.query(
            "insert into round_evidence(round_id,candidate_id,condition_id,evidence_id) values($1,$2,$3,$4)",
            [round, id, condition, proof],
        );
        return round;
    }
    await client.query(
        "insert into items(id,workspace_id,owner_id,assignee_id,kind,status,title,revision) values($1,$2,$3,$3,'standard','working','核对证据',9)",
        [item, space, actor],
    );
    const snapshot = {
        goal: "核对证据",
        description: "",
        scope: "",
        exclusions: "",
        preserve: "",
        sourceRevision: null,
        decisionIds: [],
        endpoint: "candidate",
        assigneeId: actor,
    };
    await client.query(
        "insert into agreements(id,workspace_id,item_id,version,status,snapshot,acceptor_id,author_id) values($1,$2,$3,1,'active',$4,$5,$5)",
        [agreement, space, item, snapshot, actor],
    );
    await client.query(
        "insert into conditions(id,agreement_id,ordinal,body) values($1,$2,0,'须复核')",
        [condition, agreement],
    );
    const prior = mode === "evidence" ? null : crypto.randomUUID();
    if (prior) {
        await client.query(
            "insert into candidates(id,workspace_id,item_id,agreement_id,version,author_id,body,digest,status) values($1,$2,$3,$4,1,$5,'旧稿',$6,'returned')",
            [prior, space, item, agreement, actor, "a".repeat(64)],
        );
        const returned = await recordRound(prior, "returned");
        await client.query(
            "insert into signatures(workspace_id,item_id,round_id,signer_id,verdict,reason) values($1,$2,$3,$4,'returned','原稿未说明处理方式')",
            [space, item, returned, actor],
        );
    }
    await client.query(
        "insert into candidates(id,workspace_id,item_id,agreement_id,version,author_id,body,digest,status,parent_id) values($1,$2,$3,$4,$7,$5,'旧稿',$6,$8,$9)",
        [
            candidate,
            space,
            item,
            agreement,
            actor,
            "a".repeat(64),
            prior ? 2 : 1,
            mode === "pending" ? "review" : "submitted",
            prior,
        ],
    );
    await client.query(
        "update items set agreement_id=$2,candidate_id=$3 where id=$1",
        [item, agreement, candidate],
    );

    if (mode === "pending") {
        // A later pass was frozen into the round, but the legacy ordering
        // cannot prove it is newer. Acceptance is unsafe; return must work.
        await client.query(
            "insert into evidence(workspace_id,item_id,agreement_id,candidate_id,condition_id,condition_revision,author_id,verdict,body) values($1,$2,$3,$4,$5,1,$6,'fail','首次核对缺项')",
            [space, item, agreement, candidate, condition, actor],
        );
        const round = await recordRound(candidate, "pending");
        await client.query(
            "update items set status='review',round_id=$2 where id=$1",
            [item, round],
        );
    } else if (mode === "submitted") await recordPass(candidate);
    else {
        const question = crypto.randomUUID();
        await client.query(
            "insert into questions(id,workspace_id,item_id,author_id,respondent_id,body,blocking) values($1,$2,$3,$4,$4,'应当如何处理？',false)",
            [question, space, item, actor],
        );
        await client.query(
            `insert into answers(id,workspace_id,question_id,author_id,body) values
            (uuidv7(),$1,$2,$3,'最初的答复'),(uuidv7(interval '-1 day'),$1,$2,$3,'修改后的答复')`,
            [space, question, actor],
        );
        await client.query(
            `insert into evidence(id,workspace_id,item_id,agreement_id,candidate_id,condition_id,condition_revision,author_id,verdict,body)
                values(uuidv7(),$1,$2,$3,$4,$5,1,$6,'pass','初次通过'),
                (uuidv7(interval '-1 day'),$1,$2,$3,$4,$5,1,$6,'fail','随后未通过')`,
            [space, item, agreement, candidate, condition, actor],
        );
    }
    return { item, condition, candidate };
}

test("S02: an upgrade preserves unordered answers and blocks ambiguous proof and unmodified returns", async (t) => {
    const { pool } = await database(t);
    const client = await pool.connect();
    try {
        // Replay the actual published DDL in a separate namespace, inserting
        // data at the point where evidence did not yet have item_revision.
        await client.query("create schema previous; set search_path=previous");
        const lock = await readFile("reylo/reylo.lock", "utf8");
        const actor = crypto.randomUUID(),
            space = crypto.randomUUID();
        let original: Awaited<ReturnType<typeof seed>> | undefined;
        const reused: string[] = [];
        const handoffCandidate = crypto.randomUUID();
        for (const [, file] of lock.matchAll(/^\s*- name: (.+\.sql)$/gm)) {
            await client.query(
                await readFile("reylo/migrations/" + file, "utf8"),
            );
            if (file === "20270101004028_team_work.sql") {
                const to = crypto.randomUUID();
                await client.query(
                    "insert into accounts(id,handle,password_hash) values($1,'乙','unused')",
                    [to],
                );
                await client.query(
                    "insert into members(workspace_id,user_id,role) values($1,$2,'member')",
                    [space, to],
                );
                const source = original!;
                await client.query(
                    `insert into candidates(id,workspace_id,item_id,agreement_id,version,author_id,body,digest,status)
                    select $1,workspace_id,item_id,agreement_id,10,author_id,body,digest,'accepted' from candidates where id=$2`,
                    [handoffCandidate, source.candidate],
                );
                await client.query(
                    `insert into handoffs(workspace_id,item_id,item_revision,from_id,to_id,issuer_id,accepted_id,progress,blockers,next_step)
                    values ($1,$2,10,$3,$4,$3,$5,'此前已交付','','接手后续修订')`,
                    [space, source.item, actor, to, handoffCandidate],
                );
            }
            if (file !== "20261231151809_manual_delivery_3.sql") continue;
            await client.query("insert into installation default values");
            await client.query(
                "insert into accounts(id,handle,password_hash) values($1,'甲','unused')",
                [actor],
            );
            await client.query(
                "insert into workspaces(id,name) values($1,'工作组')",
                [space],
            );
            await client.query(
                "insert into members(workspace_id,user_id,role) values($1,$2,'owner')",
                [space, actor],
            );
            original = await seed(client, actor, space, "evidence");
            for (const mode of ["submitted", "pending"] as const)
                reused.push((await seed(client, actor, space, mode)).item);
        }
        assert.ok(original);
        assert.deepEqual(
            (
                await client.query(
                    "select delivered_id,published_id from handoffs",
                )
            ).rows,
            [{ delivered_id: handoffCandidate, published_id: null }],
        );
        const { item, condition, candidate } = original;
        assert.equal(reused.length, 2);
        for (const id of reused) {
            const historic = await detail(client, actor, id);
            const action =
                historic.status === "review"
                    ? { type: "accept" as const, baseline: baseline(historic) }
                    : {
                          type: "requestReview" as const,
                          candidateId: historic.candidateId!,
                      };
            await client.query("begin");
            await assert.rejects(
                commandItem(client, actor, id, {
                    ...action,
                    operationId: crypto.randomUUID(),
                    revision: historic.revision,
                }),
                { status: 422, code: "INVALID_TRANSITION" },
            );
            await client.query("rollback");
            assert.deepEqual(await detail(client, actor, id), historic);
            if (historic.status === "review") {
                await client.query("begin");
                await assert.rejects(
                    commandItem(client, actor, id, {
                        type: "return",
                        baseline: { ...baseline(historic), evidence: [] },
                        reason: "缺失冻结依据",
                        operationId: crypto.randomUUID(),
                        revision: historic.revision,
                    }),
                    { status: 409, code: "SIGNATURE_STALE" },
                );
                await client.query("rollback");
                await client.query("begin");
                await commandItem(client, actor, id, {
                    type: "return",
                    baseline: baseline(historic),
                    reason: "仍未修正",
                    operationId: crypto.randomUUID(),
                    revision: historic.revision,
                });
                await client.query("commit");
                const returned = await detail(client, actor, id);
                assert.equal(returned.status, "working");
                assert.equal(returned.acceptedId, null);
                assert.deepEqual(
                    returned.rounds.map((r) => r.signatures[0].reason).sort(),
                    ["仍未修正", "原稿未说明处理方式"].sort(),
                );
            }
        }
        const old = await detail(client, actor, item);
        assert.deepEqual(
            old.questions[0].answers.map((a) => [a.body, a.itemRevision]),
            [
                ["修改后的答复", null],
                ["最初的答复", null],
            ],
        );
        assert.equal(old.evidence.length, 2);
        assert.ok(old.evidence.every((e) => e.itemRevision === null));
        const review = {
            type: "requestReview" as const,
            candidateId: candidate,
            revision: old.revision,
            operationId: crypto.randomUUID(),
        };
        await client.query("begin");
        await assert.rejects(commandItem(client, actor, item, review), {
            status: 422,
            code: "INVALID_TRANSITION",
        });
        await client.query("rollback");
        assert.deepEqual(await detail(client, actor, item), old);
        await client.query("begin");
        const verified = await commandItem(client, actor, item, {
            type: "verify",
            candidateId: candidate,
            conditionId: condition,
            conditionRevision: 1,
            verdict: "pass",
            body: "重新核对通过",
            revision: old.revision,
            operationId: crypto.randomUUID(),
        });
        await commandItem(client, actor, item, {
            ...review,
            operationId: crypto.randomUUID(),
            revision: verified.revision,
        });
        await client.query("commit");
        const pending = await detail(client, actor, item);
        assert.deepEqual(pending.evidence.slice(0, 2), old.evidence);
        assert.equal(pending.rounds[0].evidence[0].id, pending.evidence[2].id);
        assert.equal(pending.evidence[2].itemRevision, verified.revision);
    } finally {
        client.release(true);
    }
});

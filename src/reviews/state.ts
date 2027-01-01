import type { PoolClient } from "pg";
import type { Item } from "../items/store.ts";
import { invalid } from "../write.ts";

// Shared by the review desk, inbox and planning. Callers join items i and
// questions q. Revision zero is an unordered group, not a UUID race.
export const decisionJoins = `
    left join decisions d on d.question_id=q.id and not exists(
        select from decisions n where n.question_id=q.id and n.predecessor_id=d.id)
    left join lateral (select id,action,item_revision from question_reviews
        where question_id=q.id order by item_revision desc limit 1) r on true`;
export const reviewJoins = `
    left join lateral (
        select item_revision,case when count(*)=1 then (array_agg(id))[1] end id,
            bool_or(anchor_id is not distinct from i.anchor_id) on_source
        from answers where question_id=q.id
        group by item_revision order by item_revision desc limit 1
    ) a on true
    ${decisionJoins}`;
export const disputed = `coalesce(r.action in ('conflict','reopen'),false)`;
export const needsAnswer = `(a.item_revision is null or not a.on_source or
    (${disputed} and a.item_revision<=r.item_revision))`;
// M1 decisions predate question_reviews. Match the exact decision's durable
// item command, not an arbitrary event on the question or a wall clock.
export const newAnswer = `(d.id is not null and a.item_revision is not null and
    a.item_revision>coalesce(r.item_revision,(
        select (event.details->>'revision')::int from audit event
        where event.workspace_id=i.workspace_id and event.resource_id=i.id
            and event.command='item.decide' and event.details->>'decisionId'=d.id::text
    ),0))`;
export const needsDecision = `(not ${needsAnswer} and (d.id is null or ${disputed}
    or d.anchor_id is distinct from i.anchor_id or ${newAnswer}))`;
// currentBasis includes every formal decision, even for optional questions.
export const blocksSubmission = `((q.blocking and d.id is null) or
    (d.id is not null and d.anchor_id is distinct from i.anchor_id) or
    ((q.blocking or d.id is not null) and ${disputed}))`;

// A reply is not a verdict. Only an explicit dispute suspends a previously
// effective decision; changing the wording of an answer proves no conflict.
export async function questionsReady(
    client: PoolClient,
    itemId: string,
): Promise<boolean> {
    const { rowCount } = await client.query(
        `select from questions q cross join lateral (
        select action,decision_id from question_reviews where question_id=q.id order by item_revision desc limit 1
    ) r where q.item_id=$1 and (q.blocking or r.decision_id is not null) and r.action in ('conflict','reopen') limit 1`,
        [itemId],
    );
    return !rowCount;
}

export async function markReview(
    client: PoolClient,
    item: Item,
    actorId: string,
    questionId: string,
    decisionId: string | null,
    action: "conflict" | "reopen" | "maintain" | "resolved",
    reason: string,
) {
    await client.query(
        `insert into question_reviews(workspace_id,question_id,item_revision,decision_id,author_id,action,reason)
        values($1,$2,$3,$4,$5,$6,$7)`,
        [
            item.workspaceId,
            questionId,
            item.revision + 1,
            decisionId,
            actorId,
            action,
            reason,
        ],
    );
}

// Also checked on the ordinary item command path, inside the transaction
// inserting the new decision. A rejected decision rolls back in full.
export async function onDecided(
    client: PoolClient,
    item: Item,
    actorId: string,
    questionId: string,
    decisionId: string,
) {
    const { rowCount } = await client.query(
        `select from answers a where a.question_id=$1
        and a.anchor_id is not distinct from $2::uuid and a.item_revision > coalesce((
            select max(item_revision) from question_reviews where question_id=$1 and action in ('conflict','reopen')
        ),-1) limit 1`,
        [questionId, item.anchorId],
    );
    if (!rowCount) invalid("请指定成员先就当前原文和争议重新答复");
    await markReview(
        client,
        item,
        actorId,
        questionId,
        decisionId,
        "resolved",
        "已确认正式决定",
    );
}

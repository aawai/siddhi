import type { PoolClient } from "pg";
import type { ItemCommand } from "../../shared/items.ts";
import type { Source } from "../../shared/documents.ts";
import { createAnchor, readAnchor } from "../documents/anchors.ts";
import { invalidateRound } from "../delivery/review.ts";
import { resourceAccess } from "../identity/access.ts";
import { forbidden, invalid, notFound, Rejection } from "../write.ts";
import { onDecided, questionsReady } from "../reviews/state.ts";
import { addQuestion, itemScope, type Item } from "./store.ts";

// Read under the parent item lock. At most one leaf exists per decision
// chain, independent of clock skew or insertion order on different workers.
async function topic(client: PoolClient, item: Item, questionId: string) {
    const { rows } = await client.query<{
        respondentId: string;
        predecessorId: string | null;
        answered: boolean;
    }>(
        `select q.respondent_id as "respondentId",d.id as "predecessorId",
          exists(select from answers where question_id=q.id) as answered
          from questions q left join decisions d on d.question_id=q.id and not exists
             (select from decisions n where n.question_id=q.id and n.predecessor_id=d.id)
          where q.id=$1 and q.item_id=$2`,
        [questionId, item.id],
    );
    return rows[0] ?? notFound();
}
export async function staleDecision(
    client: PoolClient,
    item: Item,
    questionId: string,
): Promise<never> {
    const { predecessorId } = await topic(client, item, questionId);
    throw new Rejection(
        409,
        "DECISION_STALE",
        "正式决定或原文已有变化，请重新核对",
        { predecessorId, revision: item.revision },
    );
}

export async function currentSource(
    client: PoolClient,
    item: Item,
    actorId: string,
    { readOnly = false }: { readOnly?: boolean } = {},
) {
    if (!item.anchorId) return null;
    const anchor = await readAnchor(client, actorId, item.anchorId, !readOnly);
    if (anchor.sourceStatus === "hidden") notFound();
    return anchor.sourceStatus === "current"
        ? anchor.source!.revision
        : undefined;
}
export async function reselect(
    client: PoolClient,
    item: Item,
    actorId: string,
    source: Source,
) {
    if (!item.anchorId) invalid("此事项没有可复核的来源");
    const old = await readAnchor(client, actorId, item.anchorId, true);
    if (!old.source || old.source.documentId !== source.documentId) notFound();
    if (old.source.revision === source.revision)
        invalid("原文仍是当前修订，无需重新定位");
    const anchorId = await createAnchor(
        client,
        actorId,
        itemScope(item),
        source,
    );
    await client.query(
        `insert into item_source_history(workspace_id,item_id,item_revision,anchor_id)
        values($1,$2,$3,$4)`,
        [item.workspaceId, item.id, item.revision, item.anchorId],
    );
    item.anchorId = anchorId;
    await invalidateRound(client, item);
}

export async function discuss(
    client: PoolClient,
    item: Item,
    actorId: string,
    command: Extract<ItemCommand, { type: "ask" | "answer" | "decide" }>,
) {
    if (command.type === "ask") {
        await resourceAccess(
            client,
            itemScope(item),
            command.respondentId,
            true,
        );
        const questionId = await addQuestion(
            client,
            item,
            actorId,
            command,
            item.revision + 1,
        );
        if (command.blocking) await invalidateRound(client, item);
        return { questionId };
    }
    const { questionId, body } = command;
    const { respondentId, answered, predecessorId } = await topic(
        client,
        item,
        questionId,
    );
    if (command.type === "answer") {
        if (respondentId !== actorId) forbidden();
        await client.query(
            "insert into answers(workspace_id,question_id,body,author_id,anchor_id,item_revision) values($1,$2,$3,$4,$5,$6)",
            [
                item.workspaceId,
                questionId,
                body,
                actorId,
                item.anchorId,
                item.revision + 1,
            ],
        );
        return { questionId };
    }
    if (actorId !== item.ownerId) forbidden();
    if (!answered) invalid("请先由指定成员答复，再确认决定");
    if (
        predecessorId !== command.predecessorId ||
        (await currentSource(client, item, actorId)) !== command.sourceRevision
    )
        return staleDecision(client, item, questionId);
    const decision = await client.query<{ id: string }>(
        `insert into decisions(workspace_id,question_id,body,author_id,predecessor_id,anchor_id)
        values($1,$2,$3,$4,$5,$6) returning id`,
        [
            item.workspaceId,
            questionId,
            body,
            actorId,
            predecessorId,
            item.anchorId,
        ],
    );
    const decisionId = decision.rows[0].id;
    await onDecided(client, item, actorId, questionId, decisionId);
    await invalidateRound(client, item);
    return { questionId, decisionId };
}

export async function currentBasis(
    client: PoolClient,
    item: Item,
    actorId: string,
    options?: { readOnly?: boolean },
) {
    const sourceRevision = await currentSource(client, item, actorId, options);
    if (
        sourceRevision === undefined ||
        !(await questionsReady(client, item.id))
    )
        return null;
    const { rows } = await client.query<{
        blocking: boolean;
        decisionId: string | null;
        anchorId: string | null;
    }>(
        `select q.blocking,d.id as "decisionId",d.anchor_id as "anchorId"
         from questions q left join decisions d on d.question_id=q.id and not exists
             (select from decisions n where n.question_id=q.id and n.predecessor_id=d.id)
         where q.item_id=$1 order by q.item_revision,q.id`,
        [item.id],
    );
    const decisionIds: string[] = [];
    for (const q of rows) {
        if (!q.decisionId) {
            if (q.blocking) return null;
        } else {
            if (q.anchorId !== item.anchorId) return null;
            decisionIds.push(q.decisionId);
        }
    }
    return { sourceRevision, decisionIds };
}

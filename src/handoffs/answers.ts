import type { PoolClient } from "pg";
import { answerDuties, type TransferAnswer } from "../../shared/handoffs.ts";
import { needsAnswer, reviewJoins } from "../reviews/state.ts";
import { resourceAccess } from "../identity/access.ts";
import { authorizeItem, getItem, itemScope } from "../items/store.ts";
import {
    applyOnce,
    forbidden,
    invalid,
    notFound,
    Rejection,
} from "../write.ts";

// Match the decision gate: a reply on this anchor after the last dispute
// counts regardless of who currently holds the duty. Archive hides work;
// it does not discharge it. Closing the item suspends all answer duties.
export const outstanding = `i.status not in ('done','cancelled') and ${needsAnswer}`;

export async function duties(client: PoolClient, actorId: string, id: string) {
    const item = await getItem(client, actorId, id);
    const { rows } = await client.query(
        `select array(
        select q.id from questions q join items i on i.id=q.item_id ${reviewJoins}
        where i.id=$1 and i.owner_id=$2 and ${outstanding} order by q.item_revision,q.id
    ) as pending, array(
        select json_build_object('questionId',details->>'questionId','fromId',details->>'fromId',
            'toId',details->>'toId','issuerId',actor_id,'revision',details->'revision','createdAt',created_at)
        from audit where resource_id=$1 and workspace_id=$3 and command='item.transferAnswer'
        and ($4 or actor_id=$2 or $2::uuid::text in (details->>'fromId',details->>'toId'))
        order by (details->>'revision')::int desc
    ) as history`,
        [id, actorId, item.workspaceId, item.ownerId === actorId],
    );
    return answerDuties.parse({ revision: item.revision, ...rows[0] });
}

export async function reassignAnswer(
    client: PoolClient,
    actorId: string,
    id: string,
    input: TransferAnswer,
) {
    const item = await getItem(client, actorId, id, true);
    const { operationId, questionId, toId } = input;
    return applyOnce(
        client,
        {
            actorId,
            workspaceId: item.workspaceId,
            operationId,
            command: "item.transferAnswer",
        },
        { id, ...input },
        (resource) => authorizeItem(client, actorId, resource, true),
        async () => {
            if (actorId !== item.ownerId) forbidden();
            if (item.revision !== input.revision)
                throw new Rejection(
                    409,
                    "ITEM_STALE",
                    "事项已有更新，请核对最新内容",
                    { revision: item.revision },
                );
            const { rows } = await client.query<{
                fromId: string;
                pending: boolean;
            }>(
                `select q.respondent_id as "fromId", ${outstanding} as pending
                from questions q join items i on i.id=q.item_id ${reviewJoins} where i.id=$1 and q.id=$2`,
                [id, questionId],
            );
            const { fromId, pending } = rows[0] ?? notFound();
            if (!pending) invalid("只能改派未结束事项中的待答问题");
            if (fromId === toId) invalid("请选择其他答复人");
            await resourceAccess(client, itemScope(item), toId, true);
            await client.query(
                "update questions set respondent_id=$1 where item_id=$2 and id=$3",
                [toId, id, questionId],
            );
            const revision = item.revision + 1;
            await client.query(
                "update items set revision=$2,updated_at=clock_timestamp() where id=$1",
                [id, revision],
            );
            return { id, revision, details: { questionId, fromId, toId } };
        },
    );
}

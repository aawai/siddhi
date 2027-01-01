import type { PoolClient } from "pg";
import { handoffHistory } from "../../shared/handoffs.ts";
import type { HandoffRequest } from "../../shared/team.ts";
import { abandon } from "../delivery/candidates.ts";
import { requireSettled } from "../delivery/publication.ts";
import { resourceAccess } from "../identity/access.ts";
import { authorizeItem, getItem, itemScope } from "../items/store.ts";
import { applyOnce, forbidden, invalid, Rejection } from "../write.ts";

// A historical handoff is never a grant. Read the item and its envelope in
// the caller's authorized snapshot, including when used outside HTTP.
export async function itemHandoffs(
    client: PoolClient,
    actorId: string,
    itemId: string,
) {
    const item = await getItem(client, actorId, itemId);
    const result = await client.query(
        `select id,item_id as "itemId",item_revision as "itemRevision",
            from_id as "fromId",to_id as "toId",issuer_id as "issuerId",
            agreement_id as "agreementId",candidate_id as "candidateId",accepted_id as "acceptedId",
            delivered_id as "deliveredId",published_id as "publishedId",
            progress,blockers,next_step as next,to_json(created_at) as "createdAt"
         from handoffs where item_id=$1 and ($2 or $3 in (from_id,to_id,issuer_id))
         order by item_revision desc`,
        [itemId, actorId === item.ownerId, actorId],
    );
    return handoffHistory.parse(result.rows);
}

export async function handoff(
    client: PoolClient,
    actorId: string,
    id: string,
    input: HandoffRequest,
    role: "assignee" | "owner",
) {
    const item = await getItem(client, actorId, id, true);
    const { workspaceId, ownerId, assigneeId } = item;
    const { operationId, toId, progress, blockers, next } = input;
    const owner = role === "owner";
    const command = owner ? "item.transferOwner" : "item.handoff";
    return applyOnce(
        client,
        { actorId, workspaceId, operationId, command },
        { id, ...input },
        (resource) => authorizeItem(client, actorId, resource, true),
        async () => {
            if (actorId !== ownerId && (owner || actorId !== assigneeId))
                forbidden();
            if (item.revision !== input.revision)
                throw new Rejection(
                    409,
                    "ITEM_STALE",
                    "事项已有更新，请核对最新内容",
                    { revision: item.revision },
                );
            const closed =
                item.status === "done" || item.status === "cancelled";
            if (closed && !owner) invalid("已结束的事项只能移交负责人");
            await requireSettled(client, item);
            const fromId = owner ? ownerId : (assigneeId ?? ownerId);
            if (fromId === toId) invalid("请指定其他接手人");
            await resourceAccess(client, itemScope(item), toId, true);
            const revision = item.revision + 1;
            const { rows } = await client.query<{ id: string }>(
                `insert into handoffs(workspace_id,item_id,item_revision,from_id,to_id,issuer_id,
                    agreement_id,candidate_id,accepted_id,progress,blockers,next_step,delivered_id,published_id)
                 values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) returning id`,
                [
                    workspaceId,
                    id,
                    revision,
                    fromId,
                    toId,
                    actorId,
                    item.agreementId,
                    item.candidateId,
                    item.acceptedId,
                    progress,
                    blockers,
                    next,
                    item.deliveredId,
                    item.publishedId,
                ],
            );
            // Retire even pending drafts: a transfer back must not resurrect
            // earlier authority, stale evidence, or a half-signed round.
            // A closed item's candidate and signed round are historical
            // facts, not live work to abandon or transfer.
            if (!closed) await abandon(client, item);
            await client.query(
                "update agreements set status='superseded' where item_id=$1 and status in ('active','pending','draft')",
                [id],
            );
            const responsible = owner ? toId : ownerId;
            const executor = closed
                ? null
                : owner && assigneeId && assigneeId !== ownerId
                  ? assigneeId
                  : toId;
            await client.query(
                `update items set owner_id=$2,assignee_id=$3,revision=$4,kind='standard',status=$5,
                    agreement_id=null,candidate_id=$6,round_id=$7,updated_at=clock_timestamp() where id=$1`,
                [
                    id,
                    responsible,
                    executor,
                    revision,
                    item.status,
                    item.candidateId,
                    item.roundId,
                ],
            );
            return {
                id,
                revision,
                details: {
                    handoffId: rows[0].id,
                    fromId,
                    toId,
                    ownerId: responsible,
                    assigneeId: executor,
                    status: item.status,
                },
            };
        },
    );
}

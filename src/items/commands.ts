import type { PoolClient } from "pg";
import type { ItemCommand } from "../../shared/items.ts";
import { canCommand } from "../../shared/transitions.ts";
import { applyOnce, forbidden, invalid, Rejection } from "../write.ts";
import { abandon, quickResult } from "../delivery/candidates.ts";
import { invalidateRound, sign, staleSignature } from "../delivery/review.ts";
import { authorizeItem, getItem, type Item } from "./store.ts";

async function execute(
    client: PoolClient,
    item: Item,
    actorId: string,
    command: ItemCommand,
) {
    if (command.revision !== item.revision) {
        if (command.type === "accept" || command.type === "return")
            staleSignature(item);
        throw new Rejection(409, "ITEM_STALE", "事项已有更新，请核对最新内容", {
            revision: item.revision,
        });
    }
    if (!canCommand(item.status, command.type)) invalid("当前状态不允许此操作");
    if (actorId !== item.ownerId) forbidden();
    switch (command.type) {
        case "start":
            item.status = "working";
            break;
        case "expand":
            if (item.kind !== "quick") invalid("已是标准事项");
            await abandon(client, item);
            await client.query(
                "update agreements set status='superseded' where id=$1",
                [item.agreementId],
            );
            item.kind = "standard";
            item.agreementId = null;
            break;
        case "cancel":
            await invalidateRound(client, item);
            item.status = "cancelled";
            break;
        case "restore":
            item.status = "working";
            break;
        case "reopen":
            item.status = "working";
            item.roundId = null;
            item.candidateId = null;
            break;
        case "submit":
            if (item.kind !== "quick") invalid("标准事项须先固定交付约定");
            await quickResult(client, item, command.body);
            break;
        case "accept":
        case "return":
            await sign(client, item, actorId, command);
            break;
        default:
            invalid("当前事项不支持此操作");
    }
}
export async function commandItem(
    client: PoolClient,
    actorId: string,
    id: string,
    input: ItemCommand,
) {
    const item = await getItem(client, actorId, id, true);
    const { workspaceId } = item;
    return applyOnce(
        client,
        {
            actorId,
            workspaceId,
            command: "item." + input.type,
            operationId: input.operationId,
        },
        { id, ...input },
        (resource) => authorizeItem(client, actorId, resource, true),
        async () => {
            await execute(client, item, actorId, input);
            const { rows } = await client.query<{ revision: number }>(
                `update items set status=$2,kind=$3,assignee_id=$4,agreement_id=$5,candidate_id=$6,
                round_id=$7,accepted_id=$8,delivered_id=$9,revision=revision+1,updated_at=clock_timestamp()
                where id=$1 returning revision`,
                [
                    id,
                    item.status,
                    item.kind,
                    item.assigneeId,
                    item.agreementId,
                    item.candidateId,
                    item.roundId,
                    item.acceptedId,
                    item.deliveredId,
                ],
            );
            return {
                id,
                revision: rows[0].revision,
                details: {
                    status: item.status,
                    agreementId: item.agreementId,
                    candidateId: item.candidateId,
                    roundId:
                        input.type === "return"
                            ? input.baseline.roundId
                            : item.roundId,
                },
            };
        },
    );
}

import type { PoolClient } from "pg";
import type { ItemCommand } from "../../shared/items.ts";
import { canCommand } from "../../shared/transitions.ts";
import { applyOnce, forbidden, invalid, Rejection } from "../write.ts";
import { abandon, quickResult } from "../delivery/candidates.ts";
import {
    grantRevision,
    invalidateRound,
    sign,
    staleSignature,
} from "../delivery/review.ts";
import { authorizeItem, getItem, type Item } from "./store.ts";
import {
    activeAgreement,
    assign,
    confirm,
    propose,
    recheckForResume,
} from "../delivery/agreements.ts";
import { manualDelivery } from "../delivery/manual.ts";
import { publication, requireSettled } from "../delivery/publication.ts";
import { discuss, reselect, staleDecision } from "./discussion.ts";

import { indexItem } from "../search/index.ts";
import { authorizeInstance } from "../knowledge/instances.ts";

export async function executeItem(
    client: PoolClient,
    item: Item,
    actorId: string,
    command: ItemCommand,
    adoptionRunId?: string,
    delegatedRunId?: string,
) {
    const owner = actorId === item.ownerId;
    if (command.revision !== item.revision) {
        if (command.type === "decide" && owner)
            return staleDecision(client, item, command.questionId);
        if (command.type === "accept" || command.type === "return")
            staleSignature(item);
        throw new Rejection(409, "ITEM_STALE", "事项已有更新，请核对最新内容", {
            revision: item.revision,
        });
    }
    if (!canCommand(item.status, command.type)) invalid("当前状态不允许此操作");
    if (item.kind === "quick" && !owner) forbidden();
    if (
        delegatedRunId &&
        command.type !== "verify" &&
        command.type !== "requestReview"
    )
        forbidden();
    if (command.type !== "recordPublish" && command.type !== "approvePublish")
        await requireSettled(client, item);
    switch (command.type) {
        case "start":
            if (!owner && actorId !== item.assigneeId) forbidden();
            item.status = "working";
            break;
        case "expand":
            if (!owner) forbidden();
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
            if (!owner) forbidden();
            await invalidateRound(client, item);
            item.status = "cancelled";
            break;
        case "restore":
        case "reopen":
            if (!owner) forbidden();
            if (item.kind === "standard") await recheckForResume(client, item);
            if (command.type === "reopen" && command.correction) {
                const { sourceId, range, reason } = command.correction;
                if (sourceId !== item.acceptedId)
                    invalid("请以最近认可版为修订来源");
                await grantRevision(
                    client,
                    item,
                    actorId,
                    sourceId,
                    range,
                    reason,
                );
            }
            item.status = "working";
            item.roundId = null;
            if (command.type === "reopen") item.candidateId = null;
            break;
        case "accept":
        case "return":
            if (item.kind === "standard")
                await activeAgreement(client, item, actorId, command.type);
            return sign(client, item, actorId, command);
        case "submit":
            if (item.kind === "quick") {
                if (
                    command.agreementId ||
                    command.revisionScopeId ||
                    command.implementations ||
                    command.attachmentIds ||
                    command.gitRevisionId ||
                    command.sources
                )
                    invalid("快速事项只接受本人结果说明");
                return quickResult(client, item, command.body);
            }
            return manualDelivery(
                client,
                item,
                actorId,
                command,
                adoptionRunId,
            );
        case "approvePublish":
        case "recordPublish":
            if (item.kind !== "standard") invalid("请先展开为标准事项");
            return publication(client, item, actorId, command);
        case "restoreCandidate":
        case "expandRevision":
        case "approveException":
        case "abandon":
        case "requestReview":
        case "verify":
            if (item.kind !== "standard") invalid("请先展开为标准事项");
            return manualDelivery(
                client,
                item,
                actorId,
                command,
                undefined,
                delegatedRunId,
            );
        case "ask":
        case "answer":
        case "decide":
            if (item.kind !== "standard") invalid("请先展开为标准事项");
            return discuss(client, item, actorId, command);
        case "assign":
        case "propose":
        case "reselect":
        case "requestConfirmation":
        case "activate":
            if (!owner) forbidden();
            if (item.kind !== "standard") invalid("请先展开为标准事项");
            if (command.type === "assign")
                return assign(client, item, command.assigneeId);
            if (command.type === "propose")
                return propose(client, item, command);
            if (command.type === "reselect")
                return reselect(client, item, actorId, command.source);
            return confirm(client, item, command);
    }
}
export async function commandItem(
    client: PoolClient,
    actorId: string,
    id: string,
    input: ItemCommand,
    // Only the server's validated adoption path can provide this origin.
    adoptionRunId?: string,
    delegatedRunId?: string,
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
        { id, ...input, adoptionRunId, delegatedRunId },
        async (resource) => {
            await authorizeItem(client, actorId, resource, true);
            if (input.type === "propose")
                await authorizeInstance(
                    client,
                    actorId,
                    resource,
                    input.operationId,
                    true,
                );
        },
        async () => {
            const extra = await executeItem(
                client,
                item,
                actorId,
                input,
                adoptionRunId,
                delegatedRunId,
            );
            const { rows } = await client.query<{ revision: number }>(
                `update items set status=$2,kind=$3,assignee_id=$4,agreement_id=$5,candidate_id=$6,
                round_id=$7,accepted_id=$8,delivered_id=$9,anchor_id=$10,published_id=$11,revision=revision+1,updated_at=clock_timestamp()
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
                    item.anchorId,
                    item.publishedId,
                ],
            );
            if (input.type === "decide") await indexItem(client, id);
            return {
                id,
                revision: rows[0].revision,
                details: {
                    ...extra,
                    delegatedRunId,
                    acceptedId: item.acceptedId,
                    deliveredId: item.deliveredId,
                    publishedId: item.publishedId,
                    status: item.status,
                    assigneeId: item.assigneeId,
                    anchorId: item.anchorId,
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

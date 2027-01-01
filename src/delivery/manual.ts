import type { PoolClient } from "pg";
import { requireDependencies } from "../graph/edges.ts";
import type { ItemCommand } from "../../shared/items.ts";
import type { Item } from "../items/store.ts";
import { forbidden, invalid } from "../write.ts";
import { activeAgreement } from "./agreements.ts";
import { abandon, addCandidate } from "./candidates.ts";
import { beginReview } from "./review.ts";

type DeliveryCommand = Extract<
    ItemCommand,
    { type: "submit" | "verify" | "requestReview" | "abandon" }
>;
export async function manualDelivery(
    client: PoolClient,
    item: Item,
    actorId: string,
    input: DeliveryCommand,
    adoptionRunId?: string,
) {
    const executor = actorId === item.assigneeId;
    if (input.type === "abandon") {
        if (!executor) forbidden();
        if (item.candidateId !== input.candidateId) invalid("请选择当前候选");
        const result = await client.query(
            "select from candidates where id=$1 and status in ('submitted','review')",
            [item.candidateId],
        );
        if (!result.rowCount) invalid("只能放弃待验证或送验中的稿件");
        return abandon(client, item);
    }
    const agreement = await activeAgreement(
        client,
        item,
        actorId,
        false,
        input.type === "verify" ? input.conditionId : undefined,
    );
    if (input.type === "submit") {
        if (!executor) forbidden();
        if (input.agreementId !== agreement.id) invalid("提交时请指定当前约定");
        const { decisionIds } = agreement.snapshot;
        const { implementations } = input;
        const remaining = new Set(decisionIds);
        if (
            !implementations ||
            implementations.length !== decisionIds.length ||
            implementations.some((i) => !remaining.delete(i.decisionId))
        )
            invalid("请为每个当前决定分别填写改动位置和落地证据");
        return addCandidate(
            client,
            item,
            actorId,
            input.body,
            implementations,
            input,
            adoptionRunId,
        );
    }
    if (input.candidateId !== item.candidateId)
        invalid("候选已更换，请重新核对");
    const candidate = await client.query(
        "select from candidates where id=$1 and agreement_id=$2 and status='submitted'",
        [item.candidateId, agreement.id],
    );
    if (!candidate.rowCount) invalid("此版本已结束，请提交新候选后再验证");
    if (input.type === "requestReview") {
        if (!executor && actorId !== item.ownerId) forbidden();
        return beginReview(
            client,
            item,
            JSON.stringify(await requireDependencies(client, item, actorId)),
        );
    }
    if (
        !executor &&
        actorId !== agreement.acceptorId &&
        !agreement.snapshot.signerIds?.includes(actorId)
    )
        forbidden();
    const snapshot = JSON.stringify(
        await requireDependencies(client, item, actorId),
    );
    const result = await client.query(
        `insert into evidence(workspace_id,item_id,agreement_id,candidate_id,condition_id,condition_revision,author_id,verdict,body,item_revision,dependency_snapshot)
      select $1,$2,agreement_id,$4,id,revision,$7,$8,$9,$10,$11 from conditions where agreement_id=$3 and id=$5 and revision=$6`,
        [
            item.workspaceId,
            item.id,
            item.agreementId,
            item.candidateId,
            input.conditionId,
            input.conditionRevision,
            actorId,
            input.verdict,
            input.body,
            item.revision + 1,
            snapshot,
        ],
    );
    if (!result.rowCount) invalid("请重新核对条件及修订");
}

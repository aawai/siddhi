import type { PoolClient } from "pg";
import { requireDependencies } from "../graph/edges.ts";
import type { ItemCommand } from "../../shared/items.ts";
import type { Item } from "../items/store.ts";
import { fingerprint, forbidden, invalid, Rejection } from "../write.ts";
import { activeAgreement } from "./agreements.ts";
import { abandon, addCandidate } from "./candidates.ts";
import { beginReview, currentScope, grantRevision } from "./review.ts";
import { approveException } from "./exceptions.ts";
import { restoreCandidate } from "./restore.ts";

type DeliveryCommand = Extract<
    ItemCommand,
    {
        type:
            | "submit"
            | "verify"
            | "requestReview"
            | "abandon"
            | "restoreCandidate"
            | "expandRevision"
            | "approveException";
    }
>;
export async function manualDelivery(
    client: PoolClient,
    item: Item,
    actorId: string,
    input: DeliveryCommand,
    adoptionRunId?: string,
    delegatedRunId?: string,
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
    if (
        delegatedRunId &&
        (!executor || actorId !== item.ownerId || agreement.snapshot.verifierId)
    )
        forbidden();
    if (input.type === "expandRevision") {
        const scope = await currentScope(client, item);
        if (!scope || scope.id !== input.revisionScopeId)
            invalid("修订授权已变化，请重新核对");
        if (
            actorId !== item.ownerId &&
            actorId !== agreement.acceptorId &&
            actorId !== scope.author_id
        )
            forbidden();
        if (agreement.snapshot.independent && executor) forbidden();
        const { range } = input;
        if (
            range &&
            (range.first > scope.first_line ||
                range.last < scope.last_line ||
                (range.first === scope.first_line &&
                    range.last === scope.last_line))
        )
            invalid("新范围必须包含并扩大原授权范围");
        return grantRevision(
            client,
            item,
            actorId,
            scope.source_id,
            range,
            input.reason,
        );
    }
    if (input.type === "restoreCandidate") {
        if (!executor) forbidden();
        if (input.agreementId !== agreement.id) invalid("恢复时请指定当前约定");
        return restoreCandidate(client, item, actorId, input.candidateId);
    }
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
            { adoptionRunId, revisionScopeId: input.revisionScopeId },
        );
    }
    if (input.candidateId !== item.candidateId)
        invalid("候选已更换，请重新核对");
    const candidate = await client.query(
        "select author_id from candidates where id=$1 and agreement_id=$2 and status='submitted'",
        [item.candidateId, agreement.id],
    );
    if (!candidate.rowCount) invalid("此版本已结束，请提交新候选后再验证");
    if (input.type === "approveException")
        return approveException(client, item, actorId, input);
    if (input.type === "requestReview") {
        if (!executor && actorId !== item.ownerId) forbidden();
        return beginReview(
            client,
            item,
            JSON.stringify(await requireDependencies(client, item, actorId)),
        );
    }
    const { verifierId } = agreement.snapshot;
    if (verifierId) {
        if (actorId !== verifierId || candidate.rows[0].author_id === actorId)
            forbidden();
    } else if (
        !executor &&
        actorId !== agreement.acceptorId &&
        !agreement.snapshot.signerIds?.includes(actorId)
    )
        forbidden();
    // Older clients may omit the digest only for an empty condition scope.
    const dependencies = await requireDependencies(
        client,
        item,
        actorId,
        [],
        input.conditionId,
    );
    if (
        input.dependencyDigest !==
        (dependencies.length ? fingerprint(dependencies) : undefined)
    )
        throw new Rejection(
            422,
            "DEPENDENCY_STALE",
            "依赖版本已变化或尚未核对。请核对最新依赖后再提交本条证据。",
        );
    const snapshot = JSON.stringify(dependencies);
    const result = await client.query(
        `insert into evidence(workspace_id,item_id,agreement_id,candidate_id,condition_id,condition_revision,author_id,verdict,body,item_revision,dependency_snapshot,delegated_run_id)
      select $1,$2,agreement_id,$4,id,revision,$7,$8,$9,$10,$11,$12 from conditions where agreement_id=$3 and id=$5 and revision=$6
      and ($12::uuid is null or policy ? 'match')`,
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
            delegatedRunId ?? null,
        ],
    );
    if (!result.rowCount) invalid("请重新核对条件及修订");
}

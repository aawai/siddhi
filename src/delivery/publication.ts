import type { PoolClient } from "pg";
import type { ItemCommand } from "../../shared/items.ts";
import { projectAccess, workspaceAccess } from "../identity/access.ts";
import type { Item } from "../items/store.ts";
import { forbidden, invalid, Rejection } from "../write.ts";
import { activeAgreement } from "./agreements.ts";
import { requireSignedProof } from "./review.ts";

type Publish = Extract<
    ItemCommand,
    { type: "approvePublish" | "recordPublish" }
>;

// A pending approval may already have caused an external effect. Never
// replace the candidate, even on timeout, until a human reconciles it.
export async function requireSettled(client: PoolClient, item: Item) {
    const pending = await client.query(
        `select from publication_approvals where item_id=$1 and status in ('pending','unknown')
        union all select from publication_holds where item_id=$1 limit 1`,
        [item.id],
    );
    if (pending.rowCount)
        invalid("已授权发布，请先核对原操作并登记回执，不可重复发布");
}

async function recheck(
    client: PoolClient,
    item: Item,
    actorId: string,
    input: Publish,
) {
    const { snapshot, acceptorId } = await activeAgreement(
        client,
        item,
        actorId,
        "accept",
    );
    if (
        snapshot.endpoint !== "publish" ||
        snapshot.publishTarget !== input.target
    )
        invalid("发布目标与当前约定不符");
    await requireSignedProof(
        client,
        item,
        actorId,
        [acceptorId, ...(snapshot.signerIds ?? [])],
        input.digest,
    );
}

export async function publication(
    client: PoolClient,
    item: Item,
    actorId: string,
    input: Publish,
) {
    const allowed = item.projectId
        ? (await projectAccess(client, item.projectId, actorId, true))
              .ownerId === actorId
        : (await workspaceAccess(client, item.workspaceId, actorId, true))
              .role === "owner";
    if (!allowed) forbidden();
    if (
        !item.roundId ||
        item.candidateId !== input.candidateId ||
        item.acceptedId !== input.candidateId
    )
        invalid("只能发布当前已签署的候选");
    if (input.type === "approvePublish") {
        if (input.roundId !== item.roundId) invalid("验收轮次已变更");
        await requireSettled(client, item);
        await recheck(client, item, actorId, input);
        const { rows } = await client.query<{ id: string }>(
            `insert into publication_approvals(workspace_id,item_id,candidate_id,round_id,author_id,target,digest,expires_at,generation)
             select $1,$2,$3,$4,$5,$6,$7,$8,generation from installation
             where not safe_mode and $8::timestamptz>clock_timestamp() and $8::timestamptz<=clock_timestamp()+interval '24 hours'
                and not exists(select from publication_approvals p join publication_receipts r on r.approval_id=p.id
                    where p.round_id=$4 and r.outcome='success')
                and not exists(select from recovered_publications where round_id=$4 and outcome='success')
             returning id`,
            [
                item.workspaceId,
                item.id,
                input.candidateId,
                input.roundId,
                actorId,
                input.target,
                input.digest,
                input.expiresAt,
            ],
        );
        if (!rows[0]) invalid("请核对既有发布回执及授权有效期（24 小时内）");
        return { approvalId: rows[0].id };
    }
    const { rows } = await client.query<{
        author: string;
        unknown: boolean;
        stale: boolean;
    }>(
        `select p.author_id as author,p.status='unknown' as unknown,
            (p.expires_at<=clock_timestamp() or p.generation<>t.generation or p.withdrawn_at is not null or exists(
                select from delivery_revocations where agreement_id=$7)) as stale
         from publication_approvals p cross join installation t
         where p.id=$1 and p.item_id=$2 and p.candidate_id=$3 and p.round_id=$4 and p.target=$5 and p.digest=$6
            and p.status in ('pending','unknown') and not t.safe_mode
            and not exists(select from publication_receipts r where r.approval_id=p.id and r.identifier<>$8)`,
        [
            input.approvalId,
            item.id,
            input.candidateId,
            item.roundId,
            input.target,
            input.digest,
            item.agreementId,
            input.identifier,
        ],
    );
    const approval = rows[0];
    if (!approval) invalid("授权与回执不符或已核销");
    const reconcile = input.reconcile ?? false;
    if (reconcile && input.outcome === "unknown")
        invalid("请核对原发布，记录最终结果");
    if (!reconcile) {
        if (approval.unknown || approval.stale)
            invalid("结果未知或授权已失效，请核对原发布，记录最终结果");
        if (approval.author !== actorId) forbidden();
    }
    let revoked = approval.stale;
    // Proof can expire before the permit itself. Check it before deciding
    // whether a pending operation is eligible for historical reconciliation.
    if (!revoked && (input.outcome === "success" || reconcile)) {
        try {
            await recheck(client, item, approval.author, input);
        } catch (error) {
            // A confirmed external effect must remain recordable even after
            // loss of authority, but cannot advance delivery on a stale basis.
            if (
                !reconcile ||
                !(error instanceof Rejection) ||
                ![404, 409, 422].includes(error.status)
            )
                throw error;
            revoked = true;
        }
    }
    if (reconcile && !approval.unknown && !revoked)
        invalid("授权仍有效，请由授权人登记发布结果");
    // The item lock serializes receipts. Lock the approval only after the
    // participant checks: withdrawals take member locks before approval locks.
    const status = revoked ? "revoked" : input.outcome;
    const updated = await client.query(
        `update publication_approvals set status=$2 where id=$1
         and ($2='revoked' or (withdrawn_at is null and status=$3 and expires_at>clock_timestamp()))`,
        [input.approvalId, status, approval.unknown ? "unknown" : "pending"],
    );
    if (!updated.rowCount) invalid("授权已变更，请核对原发布结果");
    const result = await client.query<{ id: string }>(
        `insert into publication_receipts(workspace_id,approval_id,author_id,identifier,evidence,outcome,reconciled)
         values($1,$2,$3,$4,$5,$6,$7) returning id`,
        [
            item.workspaceId,
            input.approvalId,
            actorId,
            input.identifier,
            input.evidence,
            input.outcome,
            reconcile,
        ],
    );

    if (status === "success") {
        item.deliveredId = item.publishedId = input.candidateId;
        item.status = "done";
    }
    return {
        approvalId: input.approvalId,
        publicationReceiptId: result.rows[0].id,
        outcome: input.outcome,
        reconcile,
    };
}

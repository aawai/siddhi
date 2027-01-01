import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import {
    agreementSnapshot,
    type AgreementSnapshot,
    type ItemCommand,
    type Proposal,
} from "../../shared/items.ts";
import {
    bindClauses,
    clausesCurrent,
    conditionClausesCurrent,
} from "../clauses/basis.ts";
import { resourceAccess } from "../identity/access.ts";
import { bindTemplate } from "../knowledge/instances.ts";
import { currentBasis } from "../items/discussion.ts";
import { itemScope, type Item } from "../items/store.ts";
import { invalid, Rejection } from "../write.ts";
import { abandon } from "./candidates.ts";
import { invalidateRound, staleSignature } from "./review.ts";

type Agreement = {
    id: string;
    acceptorId: string;
    snapshot: AgreementSnapshot;
};
async function checkParticipants(
    client: PoolClient,
    item: Item,
    actorId: string,
    assigneeId: string,
    acceptorId: string,
    signerIds: string[] = [],
    independent = false,
    verifierId?: string,
    riskOwners: string[] = [],
) {
    const scope = itemScope(item);
    const signers = new Set([acceptorId, ...signerIds]);
    if (independent && signers.has(assigneeId))
        invalid("独立审核时，执行人不能同时担任验收人或会签人");
    signers.add(assigneeId);
    if (verifierId === assigneeId) invalid("独立验证人不能同时提交候选");
    if (verifierId) signers.add(verifierId);
    for (const id of riskOwners) signers.add(id);
    signers.delete(actorId);
    for (const id of signers) await resourceAccess(client, scope, id, true);
}
async function validSnapshot(
    client: PoolClient,
    item: Item,
    actorId: string,
    agreement: Agreement,
    conditionId?: string,
    accepting = false,
) {
    const basis = await currentBasis(client, item, actorId);
    const snapshot = agreementSnapshot.parse(agreement.snapshot);
    if (
        !basis ||
        basis.sourceRevision !== snapshot.sourceRevision ||
        basis.decisionIds.length !== snapshot.decisionIds.length ||
        basis.decisionIds.some((id, i) => id !== snapshot.decisionIds[i])
    )
        return false;
    const {
        rows: [policy],
    } = await client.query<{ owners: string[] }>(
        `select array(select distinct policy->>'riskOwnerId' from conditions
            where agreement_id=$1 and policy ? 'riskOwnerId') owners`,
        [agreement.id],
    );
    await checkParticipants(
        client,
        item,
        actorId,
        snapshot.assigneeId,
        agreement.acceptorId,
        snapshot.signerIds,
        snapshot.independent,
        snapshot.verifierId,
        policy.owners,
    );
    // A withdrawal may have committed while participant locks were pending.
    if (
        snapshot.verifierId ||
        snapshot.endpoint === "publish" ||
        policy.owners.length
    ) {
        const revoked = await client.query(
            "select from delivery_revocations where agreement_id=$1",
            [agreement.id],
        );
        if (revoked.rowCount) return false;
    }
    return conditionId
        ? conditionClausesCurrent(
              client,
              item,
              agreement.id,
              actorId,
              conditionId,
          )
        : clausesCurrent(
              client,
              item,
              agreement.id,
              actorId,
              accepting
                  ? [agreement.acceptorId, ...(snapshot.signerIds ?? [])]
                  : undefined,
          );
}
// Resuming work must not restore a grant or silently fall back from a
// disputed draft to an older active agreement. Preserve the audit trail.
export async function recheckForResume(client: PoolClient, item: Item) {
    const { rows } = await client.query<Agreement>(
        `select id,snapshot,acceptor_id as "acceptorId" from agreements
           where item_id=$1 and status in ('active','draft','pending')`,
        [item.id],
    );
    const invalidated: string[] = [];
    for (const agreement of rows) {
        try {
            if (await validSnapshot(client, item, item.ownerId, agreement))
                continue;
        } catch (error) {
            if (!(error instanceof Rejection && error.code === "NOT_FOUND"))
                throw error;
        }
        invalidated.push(agreement.id);
    }
    if (invalidated.length) {
        if (item.agreementId) {
            if (!invalidated.includes(item.agreementId))
                invalidated.push(item.agreementId);
            await abandon(client, item);
            item.agreementId = null;
            item.assigneeId = null;
        }
        await client.query(
            "update agreements set status='superseded' where id=any($1::uuid[])",
            [invalidated],
        );
    }
    // A provisional assignment may predate the first proposal.
    if (!item.agreementId && item.assigneeId) {
        try {
            await resourceAccess(
                client,
                itemScope(item),
                item.assigneeId,
                true,
            );
        } catch (error) {
            if (!(error instanceof Rejection && error.code === "NOT_FOUND"))
                throw error;
            item.assigneeId = null;
        }
    }
}
async function nextConditions(
    client: PoolClient,
    item: Item,
    conditions: Proposal["conditions"],
) {
    const { rows } = await client.query<{
        id: string;
        body: string;
        revision: number;
        required: boolean;
        clauseIds: string[];
        policy: object;
    }>(
        'select id,revision,body,required,policy,array(select clause_id from condition_clauses where agreement_id=$1 and condition_id=c.id) as "clauseIds" from conditions c where agreement_id=$1',
        [item.agreementId],
    );
    const available = new Map(rows.map((c) => [c.id, c]));
    return conditions.map(
        ({ id, body, required, clauseIds = [], ...policy }) => {
            if (!id) return { body, required, policy, revision: 1 };
            const previous = available.get(id);
            if (!previous) invalid("条件编号必须来自当前约定，且不能重复");
            available.delete(id);
            const changed =
                previous.body !== body ||
                !isDeepStrictEqual(previous.policy, policy) ||
                previous.required !== required ||
                previous.clauseIds.length !== clauseIds.length ||
                previous.clauseIds.some((id) => !clauseIds.includes(id));
            return {
                id,
                body,
                required,
                revision: previous.revision + Number(changed),
                policy,
            };
        },
    );
}
export async function propose(
    client: PoolClient,
    item: Item,
    proposal: Proposal & { operationId: string },
) {
    const { ownerId, workspaceId, id } = item;
    const { assigneeId, acceptorId, scope, exclusions, preserve } = proposal;
    const basis = await currentBasis(client, item, ownerId);
    if (!basis) invalid("请先复核来源，并确认所有阻塞问题和过期决定");
    if (basis.sourceRevision !== proposal.sourceRevision)
        throw new Rejection(409, "ITEM_STALE", "原文版本已有变化，请重新核对", {
            revision: item.revision,
        });
    const { signerIds = [], independent = false } = proposal;
    const { verifierId, publishTarget, endpoint = "candidate" } = proposal;
    if ((endpoint === "publish") !== !!publishTarget)
        invalid("发布终点必须且仅可在约定要求发布时指定");
    if (new Set(signerIds).size !== signerIds.length) invalid("会签人不能重复");
    const additional = signerIds.filter((id) => id !== acceptorId);
    await checkParticipants(
        client,
        item,
        ownerId,
        assigneeId,
        acceptorId,
        additional,
        independent,
        verifierId,
        proposal.conditions.flatMap((c) =>
            c.riskOwnerId ? [c.riskOwnerId] : [],
        ),
    );
    const conditions = await nextConditions(client, item, proposal.conditions);
    const snapshot: AgreementSnapshot = {
        ...basis,
        signerIds: additional,
        independent,
        goal: item.title,
        description: item.description,
        scope,
        exclusions,
        preserve,
        assigneeId,
        endpoint,
        verifierId,
        publishTarget,
    };
    await invalidateRound(client, item);
    // Re-drafting creates another immutable version. The active agreement
    // remains visible until explicit confirmation of the new snapshot.
    await client.query(
        "update agreements set status='superseded' where item_id=$1 and status in ('draft','pending')",
        [id],
    );
    const { rows } = await client.query<{ id: string }>(
        `insert into agreements(workspace_id,item_id,version,status,snapshot,author_id,acceptor_id)
        select $1,$2,coalesce(max(version),0)+1,'draft',$3,$4,$5 from agreements where item_id=$2 returning id`,
        [workspaceId, id, snapshot, ownerId, acceptorId],
    );
    await client.query(
        `insert into conditions(agreement_id,id,revision,ordinal,body,required,policy)
        select $1,coalesce((c->>'id')::uuid,uuidv7()),(c->>'revision')::int,ordinality-1,c->>'body',(c->>'required')::boolean,c->'policy'
        from jsonb_array_elements($2::jsonb) with ordinality input(c,ordinality)`,
        [rows[0].id, JSON.stringify(conditions)],
    );
    if (proposal.template)
        await bindTemplate(
            client,
            item,
            rows[0].id,
            proposal,
            proposal.template,
        );
    await bindClauses(client, item, rows[0].id, proposal.conditions);
}
export async function confirm(
    client: PoolClient,
    item: Item,
    command: Extract<ItemCommand, { type: "requestConfirmation" | "activate" }>,
) {
    const activate = command.type === "activate";
    const { rows } = await client.query<Agreement>(
        'select id,snapshot,acceptor_id as "acceptorId" from agreements where item_id=$1 and id=$2 and status=$3',
        [item.id, command.agreementId, activate ? "pending" : "draft"],
    );
    const proposal = rows[0];
    if (!proposal) invalid("请选择当前待确认的约定版本");
    if (!(await validSnapshot(client, item, item.ownerId, proposal)))
        invalid("原文、条款或决定已有变化，请重新起草约定");
    if (activate) {
        await abandon(client, item);
        if (item.agreementId)
            await client.query(
                "update agreements set status='superseded' where id=$1",
                [item.agreementId],
            );
        item.agreementId = proposal.id;
        if (item.assigneeId !== proposal.snapshot.assigneeId)
            item.assigneeId = null;
    }
    await client.query("update agreements set status=$2 where id=$1", [
        proposal.id,
        activate ? "active" : "pending",
    ]);
}
export async function assign(
    client: PoolClient,
    item: Item,
    assigneeId: string,
) {
    if (item.assigneeId === assigneeId) invalid("已指派给该成员");
    if (item.agreementId) {
        const { rows } = await client.query<Agreement>(
            `select id, snapshot,acceptor_id as "acceptorId" from agreements where id=$1 and status='active' and snapshot->>'assigneeId'=$2`,
            [item.agreementId, assigneeId],
        );
        if (!rows[0]) invalid("改派执行人请先确认新版约定");
        if (!(await validSnapshot(client, item, item.ownerId, rows[0])))
            invalid("约定依据已变化，请重新核对后再指派");
    } else await resourceAccess(client, itemScope(item), assigneeId, true);
    item.assigneeId = assigneeId;
}
export async function activeAgreement(
    client: PoolClient,
    item: Item,
    actorId: string,
    signing: false | "accept" | "return" = false,
    conditionId?: string,
) {
    const { rows } = await client.query<Agreement>(
        `select id,snapshot,acceptor_id as "acceptorId" from agreements
          where item_id=$1 and id=$2 and status='active'
            and not exists(select from agreements where item_id=$1 and status in ('draft','pending'))`,
        [item.id, item.agreementId],
    );
    const current = rows[0];
    if (
        !current ||
        current.snapshot.assigneeId !== item.assigneeId ||
        !(await validSnapshot(
            client,
            item,
            actorId,
            current,
            conditionId,
            signing === "accept",
        ))
    ) {
        if (signing) staleSignature(item);
        invalid("请先核对原文、条款和决定，固定有效约定并指派执行人");
    }
    return current;
}

import type { PoolClient } from "pg";
import {
    agreementSnapshot,
    type AgreementSnapshot,
    type ItemCommand,
    type Proposal,
} from "../../shared/items.ts";
import { resourceAccess } from "../identity/access.ts";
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
) {
    const scope = itemScope(item);
    if (assigneeId !== actorId)
        await resourceAccess(client, scope, assigneeId, true);
    if (acceptorId !== assigneeId && acceptorId !== actorId)
        await resourceAccess(client, scope, acceptorId, true);
}
async function validSnapshot(
    client: PoolClient,
    item: Item,
    actorId: string,
    agreement: Agreement,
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
    await checkParticipants(
        client,
        item,
        actorId,
        snapshot.assigneeId,
        agreement.acceptorId,
    );
    return true;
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
    }>(
        "select id,revision,body,required from conditions where agreement_id=$1",
        [item.agreementId],
    );
    const available = new Map(rows.map((c) => [c.id, c]));
    return conditions.map(({ id, body, required }) => {
        if (!id) return { body, required, revision: 1 };
        const previous = available.get(id);
        if (!previous) invalid("条件编号必须来自当前约定，且不能重复");
        available.delete(id);
        const changed =
            previous.body !== body || previous.required !== required;
        return {
            id,
            body,
            required,
            revision: previous.revision + Number(changed),
        };
    });
}
export async function propose(
    client: PoolClient,
    item: Item,
    proposal: Proposal,
) {
    const { ownerId, workspaceId, id } = item;
    const { assigneeId, acceptorId, scope, exclusions, preserve } = proposal;
    const basis = await currentBasis(client, item, ownerId);
    if (!basis) invalid("请先复核来源，并确认所有阻塞问题和过期决定");
    if (basis.sourceRevision !== proposal.sourceRevision)
        throw new Rejection(409, "ITEM_STALE", "原文版本已有变化，请重新核对", {
            revision: item.revision,
        });
    await checkParticipants(client, item, ownerId, assigneeId, acceptorId);
    const conditions = await nextConditions(client, item, proposal.conditions);
    const snapshot: AgreementSnapshot = {
        ...basis,
        goal: item.title,
        description: item.description,
        scope,
        exclusions,
        preserve,
        assigneeId,
        endpoint: "candidate",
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
        `insert into conditions(agreement_id,id,revision,ordinal,body,required)
        select $1,coalesce((c->>'id')::uuid,uuidv7()),(c->>'revision')::int,ordinality-1,c->>'body',(c->>'required')::boolean
        from jsonb_array_elements($2::jsonb) with ordinality input(c,ordinality)`,
        [rows[0].id, JSON.stringify(conditions)],
    );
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
        invalid("原文或决定已有变化，请重新起草约定");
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
    await resourceAccess(client, itemScope(item), assigneeId, true);
    if (item.agreementId) {
        const result = await client.query(
            "select from agreements where id=$1 and status='active' and snapshot->>'assigneeId'=$2",
            [item.agreementId, assigneeId],
        );
        if (!result.rowCount) invalid("改派执行人请先确认新版约定");
    }
    item.assigneeId = assigneeId;
}
export async function activeAgreement(
    client: PoolClient,
    item: Item,
    actorId: string,
    signing = false,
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
        !(await validSnapshot(client, item, actorId, current))
    ) {
        if (signing) staleSignature(item);
        invalid("请先核对原文和决定、固定有效约定并指派执行人");
    }
    return current;
}

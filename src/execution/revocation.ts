import type { PoolClient } from "pg";
import { stale } from "./policy.ts";

export async function requireCurrentGrant(client: PoolClient, runId: string) {
    if (
        (
            await client.query(
                "select from execution_revocations where run_id=$1",
                [runId],
            )
        ).rowCount
    )
        stale();
}

const affectedRole = (
    id: string,
) => `(${id} in (g.acceptor_id,(g.snapshot->>'assigneeId')::uuid,(g.snapshot->>'verifierId')::uuid)
        or (g.snapshot->'signerIds') ? (${id})::text or exists(
            select from conditions c where c.agreement_id=g.id and c.policy->>'riskOwnerId'= (${id})::text))`;

type Loss = {
    userId: string;
    workspaceId?: string | null;
    projectId?: string | null;
};

// Recovery can remove a whole set of grants at once. Freeze this cut in the
// same transaction as the grants, even if the principals are re-added later.
export async function revokeDeliveries(client: PoolClient, losses: Loss[]) {
    if (!losses.length) return;
    await client.query(
        `with loss as materialized (
            select "userId" as uid, "workspaceId" as wid, "projectId" as pid from
              jsonb_to_recordset($1) as l("userId" uuid,"workspaceId" uuid,"projectId" uuid)
        ), revoked as (
            insert into delivery_revocations(agreement_id)
            select g.id from agreements g join items i on i.id=g.item_id
            where g.status in ('active','pending','draft')
              and (g.snapshot ? 'verifierId' or g.snapshot->>'endpoint'='publish' or exists(
                  select from conditions c where c.agreement_id=g.id and c.policy ? 'riskOwnerId'))
              and exists(select from loss where (wid is null or i.workspace_id=wid) and (pid is null or i.project_id=pid)
                and ${affectedRole("loss.uid")}) order by g.id on conflict do nothing returning agreement_id
        ), withdrawn as (
            select p.id from publication_approvals p join items i on i.id=p.item_id join loss on loss.uid=p.author_id
            where p.status in ('pending','unknown') and p.withdrawn_at is null
              and (wid is null or i.workspace_id=wid) and (pid is null or i.project_id=pid)
        ) update publication_approvals p set status='unknown',
            withdrawn_at=case when p.id in (select id from withdrawn) then clock_timestamp() else p.withdrawn_at end
          from review_rounds r where p.round_id=r.id and p.status in ('pending','unknown') and p.withdrawn_at is null
            and (p.id in (select id from withdrawn) or (p.status='pending' and r.agreement_id in (select agreement_id from revoked)))`,
        [JSON.stringify(losses)],
    );
}

// Persist the cut even if access is restored before the next heartbeat.
// The withdrawing transaction already holds the member/grant lock; never
// take the item lock in reverse order here. The execution clock completes
// the transition and records the reason under the ordinary item lock.
export async function revokeAssignments(
    client: PoolClient,
    userId: string,
    workspaceId: string | null,
    projectId: string | null,
) {
    await revokeDeliveries(client, [{ userId, workspaceId, projectId }]);
    // A dependency can still be pending: at this point there may be no run
    // whose lease can be revoked. Fence the authorization of the plan itself.
    // Once a run exists the latest attempt, not the immutable initial plan,
    // identifies its issuer. Submitted evidence survives a node change; its
    // method still needs the maintainer's and approver's authorization.
    await client.query(
        `insert into execution_method_revocations(action_id)
        select a.id from execution_actions a join items i on i.id=a.item_id
        join execution_methods m on m.id=(a.plan->'method'->>'id')::uuid
        join agreements g on g.id=(a.plan->>'agreementId')::uuid and g.item_id=i.id
        join execution_nodes n on n.id=coalesce(
            (select r.node_id from execution_runs r where r.action_id=a.id order by r.generation desc limit 1),
            (a.plan->>'nodeId')::uuid)
        where (a.state<>'submitted' or $1::uuid in (m.maintainer_id,m.approved_by))
          and ($2::uuid is null or i.workspace_id=$2) and ($3::uuid is null or i.project_id=$3)
          and ($1::uuid in (a.actor_id,n.actor_id,m.maintainer_id,m.approved_by) or ${affectedRole("$1::uuid")})
        order by a.id on conflict do nothing`,
        [userId, workspaceId, projectId],
    );
    await client.query(
        `insert into execution_revocations(run_id)
      select r.id from execution_runs r join execution_actions a on a.id=r.action_id
      join items i on i.id=a.item_id join execution_nodes n on n.id=r.node_id
      join agreements g on g.id=(a.plan->>'agreementId')::uuid and g.item_id=i.id
      where r.state in ('queued','claimed','running','waiting')
        and ($2::uuid is null or i.workspace_id=$2) and ($3::uuid is null or i.project_id=$3)
        and ($1::uuid in (a.actor_id,n.actor_id) or ${affectedRole("$1::uuid")}
          or exists(select from execution_methods m where m.id=(a.plan->'method'->>'id')::uuid
            and $1::uuid in (m.maintainer_id,m.approved_by)))
      order by r.id on conflict do nothing`,
        [userId, workspaceId, projectId],
    );
}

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
    await client.query(
        `insert into execution_revocations(run_id)
      select r.id from execution_runs r join execution_actions a on a.id=r.action_id
      join items i on i.id=a.item_id join execution_nodes n on n.id=r.node_id
      join agreements g on g.id=(a.plan->>'agreementId')::uuid and g.item_id=i.id
      where r.state in ('queued','claimed','running','waiting')
        and ($2::uuid is null or i.workspace_id=$2) and ($3::uuid is null or i.project_id=$3)
        and ($1::uuid in (a.actor_id,n.actor_id,g.acceptor_id,(g.snapshot->>'assigneeId')::uuid) or (g.snapshot->'signerIds') ? ($1::uuid)::text)
      order by r.id on conflict do nothing`,
        [userId, workspaceId, projectId],
    );
}

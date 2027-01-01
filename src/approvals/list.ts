import type { PoolClient } from "pg";
import { approvalList, type Approval } from "../../shared/approvals.ts";
import type { ActionPlan } from "../../shared/execution.ts";
import { issuerAccess } from "../execution/identity.ts";
import { materials } from "../execution/materials.ts";
import { getItem } from "../items/store.ts";
import { Rejection } from "../write.ts";

// GET runs in a read-only repeatable snapshot. Never expose a description when
// the viewer can no longer read the inputs; reauthorize under lock on writes.
export async function listApprovals(
    client: PoolClient,
    actorId: string,
    itemId: string,
) {
    const item = await getItem(client, actorId, itemId);
    const { rows } = await client.query<Approval & { plan: ActionPlan }>(
        `select p.id,p.revision,p.actor_id as "actorId",p.description,p.bounds,p.reason,
         p.decided_by as "decidedBy",to_json(p.created_at) as "createdAt",
         to_json(p.decided_at) as "decidedAt",to_json(p.consumed_at) as "consumedAt",a.plan,
         case when p.state in ('denied','consumed') then p.state
              when (p.bounds->>'expiresAt')::timestamptz<=clock_timestamp() then 'expired'
              when a.epoch<>i.generation or n.epoch<>i.generation or i.safe_mode
                or a.state<>'active' or a.actor_id<>$2 or a.plan->>'revision'<>$3::text
                or (a.plan->>'agreementId')::uuid is distinct from $4::uuid
                or a.candidate_id is distinct from $5::uuid
                or r.state not in ('claimed','running','waiting')
                or r.generation<>(p.bounds->>'generation')::int
                or r.auth_generation<>(p.bounds->>'authGeneration')::int
                or r.expires_at<=clock_timestamp() or r.deadline<=clock_timestamp()
                or n.expires_at<=clock_timestamp() or n.disabled_at is not null
                or c.disabled_at is not null or not (${issuerAccess})
                or exists(select from execution_revocations where run_id=r.id)
                then 'stale' else p.state end as state
         from execution_actions a join execution_runs r on r.action_id=a.id
         join execution_approvals p on p.run_id=r.id join execution_nodes n on n.id=r.node_id
         join execution_capabilities c on c.id=a.capability_id cross join installation i
         where a.item_id=$1 order by p.created_at desc,p.id desc`,
        [
            itemId,
            item.ownerId,
            item.revision,
            item.agreementId,
            item.candidateId,
        ],
    );
    const approvals: Approval[] = [];
    const access = new Map<string, "current" | "historical" | "hidden">();
    for (const { plan, ...entry } of rows) {
        const { actionId } = entry.bounds;
        if (!access.has(actionId)) {
            for (const historical of [false, true]) {
                try {
                    await materials(
                        client,
                        actorId,
                        item,
                        plan,
                        false,
                        false,
                        historical,
                    );
                    access.set(actionId, historical ? "historical" : "current");
                    break;
                } catch (error) {
                    if (
                        !(error instanceof Rejection) ||
                        ![404, 409, 422].includes(error.status)
                    )
                        throw error;
                    if (!historical && error.status === 409) continue;
                    access.set(actionId, "hidden");
                    break;
                }
            }
        }
        const visibility = access.get(actionId);
        if (visibility === "hidden") continue;
        if (
            visibility === "historical" &&
            (entry.state === "pending" || entry.state === "approved")
        )
            entry.state = "stale";
        approvals.push(entry);
    }
    return approvalList.parse({
        canDecide: actorId === item.ownerId,
        approvals,
    });
}

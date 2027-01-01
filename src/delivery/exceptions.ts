import type { PoolClient } from "pg";
import type { ItemCommand } from "../../shared/items.ts";
import type { Item } from "../items/store.ts";
import { requireDependencies } from "../graph/edges.ts";
import { forbidden, invalid } from "../write.ts";

// An approval never replaces a verdict. Only the latest failed check on the
// current dependency set can carry a single, non-renewable exception.
export async function approveException(
    client: PoolClient,
    item: Item,
    actorId: string,
    input: Extract<ItemCommand, { type: "approveException" }>,
) {
    const policy = await client.query<{ owner: string }>(
        `select policy->>'riskOwnerId' as owner from conditions
         where agreement_id=$1 and id=$2 and revision=$3 and required
           and policy->>'category'='quality' and not (policy ? 'match') and policy ? 'riskOwnerId'`,
        [item.agreementId, input.conditionId, input.conditionRevision],
    );
    if (!policy.rowCount) invalid("此条件或修订不允许例外");
    if (policy.rows[0].owner !== actorId) forbidden();
    const dependencies = await requireDependencies(
        client,
        item,
        actorId,
        [],
        input.conditionId,
    );
    const { rows } = await client.query<{ id: string }>(
        `insert into quality_exceptions(workspace_id,item_id,agreement_id,candidate_id,
            condition_id,condition_revision,evidence_id,author_id,reason,follow_up,expires_at,generation)
         select e.workspace_id,e.item_id,e.agreement_id,e.candidate_id,e.condition_id,e.condition_revision,
            e.id,$6,$7,$8,$9,t.generation from installation t cross join lateral (
              select * from evidence where candidate_id=$1 and condition_id=$2 and condition_revision=$3
              order by item_revision desc,id desc limit 1
         ) e where e.id=$4 and e.verdict='fail' and e.item_revision>0 and e.dependency_snapshot=$5::jsonb
           and $9::timestamptz>clock_timestamp() and $9::timestamptz<=clock_timestamp()+interval '30 days'
         on conflict (evidence_id) do nothing returning id`,
        [
            input.candidateId,
            input.conditionId,
            input.conditionRevision,
            input.evidenceId,
            JSON.stringify(dependencies),
            actorId,
            input.reason,
            input.followUp,
            input.expiresAt,
        ],
    );
    if (!rows[0]) invalid("请核对最新失败证据、既有例外和期限（30 天内）");
    return { exceptionId: rows[0].id, evidenceId: input.evidenceId };
}

import type { PoolClient } from "pg";
import type { z } from "zod";
import { signalSnapshot, type signalQuery } from "../../shared/signals.ts";
import { workspaceAccess } from "../identity/access.ts";
import { pendingRequest, visibleItem } from "../inbox/visibility.ts";
import { needsAnswer, needsDecision, reviewJoins } from "../reviews/state.ts";
import { notFound } from "../write.ts";
import {
    held,
    currentAgreement,
    invalidException,
    needsRedraft,
} from "../inbox/work.ts";
import { currentChannel, grantTag } from "./scope.ts";

// The unit of each stage count is an item, not questions or audit events.
// Keep one concrete target per stage and deduplicate across stages in totals.
const queue = `with accessible as materialized (
    select p.id,p.name from projects p where p.workspace_id=$1 and p.archived_at is null and
        (not p.private or exists(select from project_members m where m.project_id=p.id and m.user_id=$2))
    union all select null,'未归入项目'
), open_items as materialized (
    select i.id,i.workspace_id,i.revision,i.kind,i.project_id,i.owner_id,i.assignee_id,i.anchor_id,i.status,i.updated_at,i.due_at,
        i.candidate_id,i.round_id,i.agreement_id from items i
    where ${visibleItem} and i.status in ('pending','working','review')
), candidates_by_stage as (
    select i.id,i.project_id,i.updated_at,v.risk,v.hash from open_items i cross join lateral (
        select distinct on (stage.risk) stage.risk, 'question-'||q.id as hash
        from questions q ${reviewJoins}
        left join anchors src on src.id=i.anchor_id
        left join documents doc on doc.id=src.document_id and doc.workspace_id=$1
            and doc.project_id is not distinct from i.project_id and (not doc.private or doc.author_id=$2)
        cross join lateral (select case when ${needsAnswer} then 'answer'
            when ${needsDecision} or doc.revision<>src.revision then 'decision' end as risk) stage
        where q.item_id=i.id and (i.anchor_id is null or doc.id is not null) and stage.risk is not null
        order by stage.risk,q.blocking desc,q.id
    ) v
    union all select i.id,i.project_id,i.updated_at,'answer','execution-'||i.id from open_items i ${pendingRequest}
    union all select i.id,i.project_id,i.updated_at,'overdue',null from open_items i where i.due_at<current_date
    union all select i.id,i.project_id,i.updated_at,'handoff',null from open_items i
        where i.agreement_id is null and exists(select from handoffs h where h.item_id=i.id
            and h.to_id in (i.owner_id,i.assignee_id) and (i.owner_id=$2 or $2 in (h.from_id,h.to_id,h.issuer_id)))
    union all select i.id,i.project_id,i.updated_at,'interrupted','execution-'||i.id from open_items i
        where exists(select from execution_actions x where x.item_id=i.id and (
            x.state in ('stopping','review') or (x.state in ('failed','stopped') and x.actor_id=i.owner_id
            and i.kind='standard' and i.status in ('pending','working') and x.epoch=(select generation from installation)
            and (x.plan->>'revision')::int=i.revision and x.plan->>'agreementId'=i.agreement_id::text
            and x.candidate_id is not distinct from i.candidate_id
            and not exists(select from delivery_revocations v where v.agreement_id=i.agreement_id)
            and ((x.state='failed' and exists(select from execution_runs t where t.action_id=x.id and t.state='failed'
                and t.generation<=(x.plan->'limits'->>'retries')::int
                and not exists(select from execution_runs n where n.action_id=x.id
                    and (n.generation>t.generation or n.deadline<=now()))))
                -- A waiting successor cannot advance even after retries or the lease window run out.
                or exists(select from execution_actions y where y.item_id=i.id and y.state='waiting'
                    and y.actor_id=x.actor_id and y.epoch=x.epoch and y.candidate_id is not distinct from x.candidate_id
                    and y.plan->>'revision'=x.plan->>'revision' and y.plan->>'agreementId'=x.plan->>'agreementId'
                    and (y.plan->'dependsOn') ? x.id::text)))))
    union all select i.id,i.project_id,i.updated_at,'verification','candidate-'||i.candidate_id from open_items i
        join candidates c on c.id=i.candidate_id and c.status='submitted' join agreements g on g.id=i.agreement_id
        where i.status='working' and ${currentAgreement}
    union all select i.id,i.project_id,i.updated_at,case when ${invalidException} then 'recheck' else 'acceptance' end,
        'candidate-'||i.candidate_id from open_items i join review_rounds r on r.id=i.round_id and r.status='pending'
        join agreements g on g.id=r.agreement_id where i.status='review' and ${currentAgreement}
    union all select i.id,i.project_id,i.updated_at,'redraft',null from open_items i
        join agreements g on g.item_id=i.id where not ${held} and ${needsRedraft}
), stages as (
    select distinct on (id,risk) * from candidates_by_stage order by id,risk,hash
), selected as (
    select * from stages where ($3::boolean or project_id is not distinct from $4::uuid)
), page as (
    select * from selected where ($5::text is null or risk=$5) order by updated_at,id,risk limit 41 offset $6::int
) select
    (select json_agg(json_build_object('projectId',p.id,'grantTag',${grantTag},'name',p.name,'count',coalesce(v.total,0)) order by p.name,p.id)
        from accessible p left join (select project_id,count(distinct id) total from stages
            where ($5 is null or risk=$5) group by project_id) v on p.id is not distinct from v.project_id) projects,
    coalesce((select json_agg(t order by risk) from (select risk,count(*)::int as count from selected group by risk)t),'[]') counts,
    coalesce((select json_agg(json_build_object('projectId',p.project_id,'id',p.id,'title',i.title,'risk',p.risk,
        'at',p.updated_at,'hash',p.hash) order by p.updated_at,p.id,p.risk) from page p join items i using(id)),'[]') entries,
    coalesce((select json_agg(json_build_object('projectId',s.project_id,'channelId',s.id,'topic',s.topic,'revision',s.revision,
        'subscribed',s.subscribed_at is not null and ${currentChannel},
        'expiresAt',case when s.expires_at>now() and ${currentChannel} then s.expires_at end))
        from signal_channels s join installation using(generation) where s.workspace_id=$1 and s.user_id=$2
        and (s.project_id is null or s.project_id in (select id from accessible))),'[]') channels`;

export async function risksFor(
    client: PoolClient,
    workspaceId: string,
    userId: string,
    query: z.infer<typeof signalQuery>,
) {
    await workspaceAccess(client, workspaceId, userId);
    const { project, risk, page } = query;
    const {
        rows: [result],
    } = await client.query(queue, [
        workspaceId,
        userId,
        !project,
        project === "none" ? null : (project ?? null),
        risk ?? null,
        Number(page) * 40,
    ]);
    const snapshot = signalSnapshot.parse({
        ...result,
        hasMore: result.entries.length > 40,
    });
    if (
        project &&
        !snapshot.projects.some((p) => (p.projectId ?? "none") === project)
    )
        notFound();
    if (snapshot.hasMore) snapshot.entries.pop();
    return snapshot;
}

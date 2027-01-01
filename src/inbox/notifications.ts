import type { PoolClient } from "pg";
import type { InboxEntry, InboxView } from "../../shared/inbox.ts";
import { resourceAccess } from "../identity/access.ts";
import {
    currentChannel,
    eventTopic,
    childAssignment,
} from "../signals/scope.ts";
import { notFound } from "../write.ts";
import { visibleItem } from "./visibility.ts";

// One row per event, even if the actor is a follower, signer and respondent.
// Only foreign keys into the current item are exposed, never audit details.
export const eventSource = `from inbox_events e join outbox o on o.id=e.outbox_id join installation using(generation)
    join audit a on a.id=o.audit_id join items i on i.id=a.resource_id
    left join item_follows f on f.item_id=i.id and f.user_id=$2 and f.created_at<=a.created_at
    left join questions q on q.item_id=i.id and (
        (a.command in ('item.ask','item.create') and q.item_revision=(a.details->>'revision')::int)
        or (a.command in ('item.answer','item.decide','item.review','item.transferAnswer') and q.id=(a.details->>'questionId')::uuid))
    left join item_comments c on c.item_id=i.id and c.id=(a.details->>'commentId')::uuid
    left join agreements g on g.item_id=i.id and g.id=(a.details->>'agreementId')::uuid
    left join inbox_reads r on r.user_id=$2 and r.seq=e.seq
    where a.workspace_id=$1 and a.command like 'item.%' and a.actor_id<>$2 and ${visibleItem}
    and (a.command<>'item.transferAnswer' or (q.respondent_id=$2 and a.details->>'toId'=$2::uuid::text))
    `;
export const related = `(i.owner_id=$2 or f.item_id is not null or $2=any(c.mentions)
         or q.author_id=$2 or (q.respondent_id=$2 and (a.command not in ('item.create','item.ask') or not exists(
             select from audit x where x.workspace_id=i.workspace_id and x.resource_id=i.id
             and x.command='item.transferAnswer' and x.details->>'questionId'=q.id::text)))
         or (i.assignee_id=$2 and (a.details->>'assigneeId'=$2::uuid::text or exists(
             select from audit assigned where assigned.workspace_id=i.workspace_id and assigned.resource_id=i.id
             and assigned.command in ('item.create','item.assign','item.handoff','item.transferOwner')
             and assigned.details->>'assigneeId'=$2::uuid::text and assigned.created_at <= a.created_at)))
         or g.acceptor_id=$2 or (g.snapshot->'signerIds') ? $2::uuid::text
         or g.snapshot->>'verifierId'=$2::uuid::text
         or exists(select from conditions k where k.agreement_id=g.id and k.policy->>'riskOwnerId'=$2::uuid::text))`;

export const eventFields = `
        case when c.id is not null then 'comment-'||c.id when q.id is not null then 'question-'||q.id
             when a.command in ('item.submit','item.verify','item.requestReview','item.accept','item.return',
                'item.restoreCandidate','item.approveException','item.approvePublish','item.recordPublish')
             then 'candidate-'||(a.details->>'candidateId') end as hash,
        case when $2=any(c.mentions) then '提到我' when c.id is not null then '评论'
             when a.command='item.transferAnswer' then '改派给我答复'
             when q.respondent_id=$2 and a.command in ('item.create','item.ask') then '向我提问'
             when q.id is not null and a.command in ('item.create','item.ask') then '新问题'
             when a.command='item.answer' or (a.command='item.review' and a.details->>'action'='answer') then '收到答复'
             when a.command='item.decide' or (a.command='item.review' and a.details->>'action'='decide') then '正式决定'
             when a.command='item.review' then '复核进展'
             when ${childAssignment} or a.command='item.assign' then '分派' when a.command in ('item.handoff','item.transferOwner') then '交接'
             when a.command='item.requestReview' then '送验' when a.command='item.submit' then '提交候选'
             when a.command='item.accept' then '签署' when a.command='item.return' then '退回'
             when a.command='item.restoreCandidate' then '恢复为新候选' when a.command='item.approveException' then '批准质量例外'
             when a.command='item.approvePublish' then '授权发布' when a.command='item.recordPublish' then '登记发布回执'
             else '事项更新' end as label`;

const events = `${eventSource} and (${related} or exists(
    select from signal_channels s where s.workspace_id=$1 and s.user_id=$2 and s.generation=o.generation
    and s.project_id is not distinct from i.project_id and s.topic=${eventTopic}
    and s.subscribed_at<=a.created_at and ${currentChannel}))`;

export async function notifications(
    client: PoolClient,
    params: string[],
    view: InboxView,
    offset: number,
) {
    if (view !== "unread" && view !== "notifications" && view !== "mentions") {
        const { rows } = await client.query<{ unread: number }>(
            `select count(*)::int unread ${events} and r.seq is null`,
            params,
        );
        return { unread: rows[0].unread, entries: [] as InboxEntry[] };
    }
    const filter =
        view === "mentions"
            ? "$2=any(c.mentions)"
            : view === "unread"
              ? "r.seq is null"
              : "true";
    const { rows } = await client.query<{
        unread: number;
        entries: InboxEntry[];
    }>(
        `with feed as (
        select e.seq, i.id, i.title, a.created_at, r.seq is null as unread, ${filter} as selected,
        ${eventFields} ${events}
    ) select (select count(*)::int from feed where unread) unread,
        coalesce((select json_agg(page order by seq::bigint desc) from (
            select seq::text, id, title, 'item' as kind, created_at as at, unread, hash, label
            from feed where selected order by feed.seq desc limit 51 offset $3
        ) page),'[]'::json) entries`,
        [...params, offset],
    );
    return rows[0];
}

export async function readNotification(
    client: PoolClient,
    workspaceId: string,
    userId: string,
    seq: string,
) {
    const params = [workspaceId, userId, seq];
    const { rows } = await client.query<{
        projectId: string | null;
        private: boolean;
        authorId: string;
    }>(
        `select i.project_id as "projectId", i.private, i.owner_id as "authorId" ${events} and e.seq=$3 for share of i`,
        params,
    );
    await resourceAccess(
        client,
        { workspaceId, ...(rows[0] ?? notFound()) },
        userId,
        true,
    );
    await client.query(
        "insert into inbox_reads(user_id,seq) values($1,$2) on conflict do nothing",
        [userId, seq],
    );
}

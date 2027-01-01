import type { PoolClient } from "pg";
import type { InboxEntry, InboxView } from "../../shared/inbox.ts";
import { resourceAccess } from "../identity/access.ts";
import { needsAnswer, needsDecision, reviewJoins } from "../reviews/state.ts";
import { notFound } from "../write.ts";
import { visibleDocument, visibleItem } from "./visibility.ts";

const recent = `select i.id,i.title,'item' as kind,null as hash,v.visited_at as at,'事项' as label
    from recent_visits v join items i on i.id=v.item_id where v.user_id=$2 and ${visibleItem}
    union all select d.id,r.title,'document',null,v.visited_at,'文档'
    from recent_visits v join documents d on d.id=v.document_id
    join document_revisions r on r.document_id=d.id and r.revision=d.revision
    where v.user_id=$2 and ${visibleDocument}`;
const open = "i.status in ('pending','working','review')";
const item = `select i.id,i.title,'item' as kind,`;
const questions = `from items i join questions q on q.item_id=i.id
    ${reviewJoins}
    left join anchors src on src.id=i.anchor_id
    left join documents doc on doc.id=src.document_id and doc.workspace_id=i.workspace_id
        and doc.project_id is not distinct from i.project_id and (not doc.private or doc.author_id=$2)
    where ${visibleItem} and ${open} and (i.anchor_id is null or doc.id is not null)`;
const queries = {
    recent,
    assigned: `${item} null as hash,i.updated_at as at,case when i.status='pending' then '待开始' else '进行中' end as label
        from items i where ${visibleItem} and ${open} and i.status<>'review'
        and (i.assignee_id=$2 or (i.assignee_id is null and i.owner_id=$2))`,
    delegated: `${item} null as hash,i.updated_at as at,'已委托' as label from items i
        where ${visibleItem} and ${open} and i.owner_id=$2 and i.assignee_id<>$2`,
    followed: `${item} null as hash,i.updated_at as at,'关注中' as label from items i
        join item_follows f on f.item_id=i.id where f.user_id=$2 and ${visibleItem}`,
    questions: `${item} 'question-'||q.id as hash,q.created_at as at,'待答复' as label ${questions}
        and q.respondent_id=$2 and (${needsAnswer})`,
    review: `${item} 'question-'||q.id as hash,i.updated_at as at,'待决定' as label ${questions}
        and i.owner_id=$2 and ((${needsDecision}) or
            (d.id is not null and doc.revision<>src.revision and not (${needsAnswer})))
        union all ${item} 'candidate-'||i.candidate_id,i.updated_at,'待验证' from items i
        join agreements g on g.id=i.agreement_id join candidates c on c.id=i.candidate_id
        where ${visibleItem} and ${open} and c.status='submitted' and g.acceptor_id=$2
        union all ${item} null,i.updated_at,'待确认约定' from items i join agreements g on g.item_id=i.id
        where ${visibleItem} and ${open} and g.status='pending' and i.owner_id=$2`,
    acceptance: `${item} 'candidate-'||i.candidate_id as hash,r.created_at as at,'待验收' as label
        from items i join review_rounds r on r.id=i.round_id join agreements g on g.id=r.agreement_id
        where ${visibleItem} and i.status='review' and r.status='pending'
        and (g.acceptor_id=$2 or (g.snapshot->'signerIds') ? $2::uuid::text)
        and not exists(select from signatures s where s.round_id=r.id and s.signer_id=$2)`,
};

export async function work(
    client: PoolClient,
    params: string[],
    view: Exclude<InboxView, "notifications" | "mentions" | "unread">,
    offset: number,
) {
    const { rows } = await client.query<InboxEntry>(
        `select id,title,kind,hash,to_json(at) as at,label from (${queries[view]}) queue
        order by queue.at desc,id desc,hash desc limit 51 offset $3`,
        [...params, offset],
    );
    return rows;
}

export async function visitResource(
    client: PoolClient,
    workspaceId: string,
    userId: string,
    itemId?: string,
    documentId?: string,
) {
    const target = itemId ? "select owner_id" : "select author_id";
    const { rows } = await client.query<{
        authorId: string;
        projectId: string | null;
        private: boolean;
    }>(
        `${target} as "authorId",project_id as "projectId",private from ${itemId ? "items" : "documents"}
        where id=$1 and workspace_id=$2 ${itemId ? "and archived_at is null" : ""} for share`,
        [itemId ?? documentId, workspaceId],
    );
    await resourceAccess(
        client,
        { workspaceId, ...(rows[0] ?? notFound()) },
        userId,
        true,
    );
    await client.query(
        `insert into recent_visits(workspace_id,user_id,item_id,document_id,visited_at)
        values($1,$2,$3,$4,clock_timestamp()) on conflict(user_id,item_id,document_id)
        do update set visited_at=clock_timestamp()`,
        [workspaceId, userId, itemId, documentId],
    );
}

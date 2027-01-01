import type { PoolClient } from "pg";
import type { z } from "zod";
import {
    reviewContext,
    reviewRow,
    type reviewQuery,
    type ReviewRow,
} from "../../shared/reviews.ts";
import { workspaceAccess, projectAccess } from "../identity/access.ts";
import { getItem } from "../items/store.ts";
import { openDocument } from "../documents/head.ts";
import { fingerprint, notFound, Rejection } from "../write.ts";

import { disputed, needsAnswer, newAnswer, reviewJoins } from "./state.ts";

const record = (alias: "a" | "d") =>
    `case when ${alias}.id is not null then json_build_object('id',${alias}.id,'body',${alias}.body,'authorId',${alias}.author_id,'createdAt',${alias}.created_at,'sourceRevision',(select revision from anchors where id=${alias}.anchor_id)) end`;
const review = `json_build_object('action',r.action,'reason',r.reason,'authorId',r.author_id,'createdAt',r.created_at)`;
// Resolve the decision chain by predecessor, replies and reviews by item
// revision. Never infer causality from a UUID or a database wall clock.
const projection = `with visible as (
    select i.id item_id,q.id question_id,i.revision,src.revision source_revision,d.id predecessor_id,
        i.title,i.owner_id,i.project_id,q.respondent_id,q.body,q.blocking,q.created_at,
        src.id anchor_id,src.quote,doc.id document_id,doc.revision head_revision,
        imp.external_id,imp.state imported_state,imp.digest import_digest,
        a.id answer_id,r.id review_id,receipt.implementation,
        doc.revision is distinct from src.revision stale_source,
        d.id is not null and (d.anchor_id is distinct from i.anchor_id or doc.revision is distinct from src.revision) stale_decision,
        a.item_revision is not null and a.id is null unordered_answers,
        ${disputed} disputed,${needsAnswer} needs_answer,${newAnswer} new_answer,
        receipt.implementation is not null and (receipt.candidate is distinct from i.candidate_id or
            receipt.implementation->>'decisionId' is distinct from d.id::text or d.anchor_id is distinct from i.anchor_id or doc.revision is distinct from src.revision) stale_implementation
    from items i join questions q on q.item_id=i.id
    left join projects p on p.id=i.project_id
    left join anchors src on src.id=i.anchor_id
    left join documents doc on doc.id=src.document_id and doc.workspace_id=i.workspace_id
        and doc.project_id is not distinct from i.project_id and (not doc.private or doc.author_id=$2)
    left join import_entries imp on imp.item_id=i.id and imp.workspace_id=i.workspace_id
    ${reviewJoins}
    left join lateral (
        select c.id candidate, impl || jsonb_build_object('version',c.version) implementation
        from candidates c cross join lateral jsonb_array_elements(c.implementations) impl
        join decisions used on used.id::text=impl->>'decisionId' and used.question_id=q.id
        where c.item_id=i.id order by c.version desc limit 1
    ) receipt on true
    where i.workspace_id=$1 and (not i.private or i.owner_id=$2) and i.archived_at is null
        and i.status in ('pending','working','review') and (i.anchor_id is null or doc.id is not null)
        and (i.project_id is null or (p.archived_at is null and (not p.private or exists(
            select from project_members where project_id=p.id and user_id=$2))))
        and ($3::uuid is null or i.project_id=$3) and ($4::uuid is null or q.id=$4)
        and ($5='' or position(lower($5) in lower(i.title))>0 or position(lower($5) in lower(q.body))>0
            or position(lower($5) in lower(imp.external_id))>0 or exists(select from accounts u where u.id in (q.respondent_id,i.owner_id) and position(lower($5) in lower(u.handle))>0))
), filtered as (
    select *,count(*) over()::int total from visible where case $6
        when 'pending' then predecessor_id is null or disputed or stale_source or stale_decision or new_answer or stale_implementation
        when 'unanswered' then needs_answer
        when 'answered' then not needs_answer and (predecessor_id is null or disputed or new_answer or stale_decision)
        when 'attention' then disputed or stale_source or stale_decision or stale_implementation or new_answer or (predecessor_id is not null and implementation is null) or imported_state in ('applied','unverified','stale')
        when 'decided' then predecessor_id is not null and not disputed and not stale_decision
        else true end
    order by created_at,question_id limit $7 offset $8
)
select f.total,f.item_id,f.question_id,f.revision,f.source_revision,f.predecessor_id,f.anchor_id,f.import_digest,v.digest source_digest,
    f.title,f.project_id as "projectId",f.unordered_answers as "unorderedAnswers",f.owner_id as "ownerId",f.respondent_id as "respondentId",f.body question,f.blocking,
    f.external_id as "externalId",f.imported_state as "importedState",f.document_id as "documentId",v.title as "documentTitle",f.quote,f.head_revision as "headRevision",
    ${record("a")} answer,${record("d")} decision,case when r.id is not null then ${review} end review,f.implementation,
    f.stale_source as "staleSource",f.stale_decision as "staleDecision",f.disputed,f.needs_answer as "needsAnswer",f.new_answer as "newAnswer",f.stale_implementation as "staleImplementation"
from filtered f left join answers a on a.id=f.answer_id left join decisions d on d.id=f.predecessor_id
left join question_reviews r on r.id=f.review_id left join document_revisions v on v.document_id=f.document_id and v.revision=f.source_revision
order by f.created_at,f.question_id`;

type Projection = Omit<ReviewRow, "basis"> & {
    total: number;
    item_id: string;
    question_id: string;
    revision: number;
    source_revision: number | null;
    source_digest: string | null;
    anchor_id: string | null;
    import_digest: string | null;
    predecessor_id: string | null;
};
function present(record: Projection) {
    const {
        total,
        item_id: itemId,
        question_id: questionId,
        revision,
        source_revision: sourceRevision,
        source_digest: sourceDigest,
        predecessor_id: predecessorId,
        anchor_id,
        import_digest,
        ...row
    } = record;
    // Per-question digest is independent of unrelated sibling revision bumps.
    const digest = fingerprint({
        anchor_id,
        import_digest,
        itemId,
        questionId,
        sourceDigest,
        predecessorId,
        ...row,
    });
    const value = reviewRow.parse({
        ...row,
        basis: {
            itemId,
            questionId,
            revision,
            sourceRevision,
            sourceDigest,
            predecessorId,
            digest,
        },
    });
    return { total, value };
}
export async function listReviews(
    client: PoolClient,
    actorId: string,
    workspaceId: string,
    query: z.infer<typeof reviewQuery>,
) {
    if (query.projectId) {
        if (
            (await projectAccess(client, query.projectId, actorId))
                .workspaceId !== workspaceId
        )
            notFound();
    } else await workspaceAccess(client, workspaceId, actorId);
    const { rows } = await client.query<Projection>(projection, [
        workspaceId,
        actorId,
        query.projectId,
        null,
        query.q,
        query.filter,
        query.limit,
        query.offset,
    ]);
    const values: ReviewRow[] = [];
    let total = 0;
    for (const record of rows) {
        const page = present(record);
        total = page.total;
        values.push(page.value);
    }
    return { total, rows: values };
}
export async function checkpoint(
    client: PoolClient,
    actorId: string,
    workspaceId: string,
    itemId: string,
    questionId: string,
) {
    const { rows } = await client.query<Projection>(projection, [
        workspaceId,
        actorId,
        null,
        questionId,
        "",
        "all",
        1,
        0,
    ]);
    if (rows[0]?.item_id !== itemId) notFound();
    return present(rows[0]).value;
}
export async function context(
    client: PoolClient,
    actorId: string,
    id: string,
    questionId: string,
    revision: number,
) {
    const item = await getItem(client, actorId, id);
    if (item.revision !== revision)
        throw new Rejection(409, "ITEM_STALE", "事项已有更新，请刷新复核队列");
    const row = await checkpoint(
        client,
        actorId,
        item.workspaceId,
        id,
        questionId,
    );
    if (row.documentId) await openDocument(client, actorId, row.documentId);
    const { rows } = await client.query(
        `select
        array(select json_build_object('ordinal',b.ordinal,'body',b.plain_text,'selected',b.block_id=s.block_id)
            from anchors s join document_blocks origin using(document_id,revision,block_id)
            join document_blocks b on b.document_id=s.document_id and b.revision=s.revision and abs(b.ordinal-origin.ordinal)<=2
            where s.id=$1 order by b.ordinal) blocks,
        array(select ${record("a")}::jsonb || jsonb_build_object('itemRevision',nullif(a.item_revision,0))
            from answers a where a.question_id=$2 order by a.item_revision desc,a.id desc) replies,
        array(with recursive chain as (
            select * from decisions where id=$3 and question_id=$2 union all
            select prev.* from decisions prev join chain next on prev.id=next.predecessor_id
        ) select ${record("d")} from chain d) decisions,
        array(select ${review} from question_reviews r where r.question_id=$2 order by r.item_revision desc) reviews`,
        [item.anchorId, questionId, row.basis.predecessorId],
    );
    return reviewContext.parse(rows[0]);
}

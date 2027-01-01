import type { PoolClient } from "pg";
import type { Body } from "../../shared/documents.ts";
import type { ExportManifest } from "../../shared/exports.ts";
import { attachment, finish, textFile } from "./archive.ts";
import { markdown } from "./markdown.ts";

// workspaceAccess precedes this query, in the same repeatable-read snapshot.
// No administrator exception. Both ends of a link must be in the selection.
const scope = `with vp as (
    select id,name from projects p where workspace_id=$1 and archived_at is null
    and ($3::uuid is null or id=$3) and (not private or exists(
        select from project_members where project_id=p.id and user_id=$2))
), vd as (
    select id,project_id,author_id,revision,updated_at from documents
    where workspace_id=$1 and (not private or author_id=$2)
    and ((project_id is null and $3 is null) or project_id in (select id from vp))
), vi as (
    select * from items where workspace_id=$1 and archived_at is null and (not private or owner_id=$2)
    and ((project_id is null and $3 is null) or project_id in (select id from vp))
), vm as (
    select id,project_id,name,due_at,author_id,created_at from milestones where workspace_id=$1
    and ((project_id is null and $3 is null) or project_id in (select id from vp))
), vf as (
    select id,document_id,item_id,owner_id,name,mime,bytes::float8 as bytes,digest,created_at,completed_at
    from attachments where workspace_id=$1 and digest is not null and completed_at is not null and cancelled_at is null
    and (document_id in (select id from vd) or item_id in (select id from vi))
), va as (
    select * from anchors where document_id in (select id from vd)
), vc as (
    select id,document_id,revision,block_id,decider_id,author_id,created_at from clauses where document_id in (select id from vd)
), vg as (
    select * from agreements where item_id in (select id from vi) and status<>'draft'
), vs as (
    select id,document_id,revision,source,external_id,source_revision,author_id,created_at from import_sources where document_id in (select id from vd)
), vq as (
    select * from questions where item_id in (select id from vi)
), vh as (
    select h.* from handoffs h join vi i on i.id=h.item_id where i.owner_id=$2 or $2 in (h.from_id,h.to_id,h.issuer_id)
) `;

// These projections are also the archive schema. Never copy arbitrary JSON
// from audit details, input fingerprints, receipts or historical snapshots.
function dependencies(table: "e" | "r") {
    return `array(select json_build_object('id',d.item_id,'agreementId',d.agreement_id,'candidateId',d.candidate_id,'roundId',d.id)
        from jsonb_array_elements(${table}.dependency_snapshot) with ordinality x(value,n)
        join review_rounds d on d.id::text=x.value->>'roundId' and d.status='signed'
        and d.item_id::text=x.value->>'id' and d.candidate_id::text=x.value->>'candidateId' and d.agreement_id::text=x.value->>'agreementId'
        join vg g on g.id=d.agreement_id and g.item_id=d.item_id order by x.n) as dependency_snapshot`;
}
const tables = {
    workspace: `select id,name,created_at from workspaces where id=$1`,
    projects: `select * from vp order by id`,
    documents: `select * from vd order by id`,
    document_attachments: `select document_id,revision,attachment_id from document_attachments where attachment_id in (select id from vf) order by document_id,revision,attachment_id`,
    import_sources: `select * from vs order by id`,
    import_entries: `select id,source_id,item_id,external_id,snapshot,digest,state,evidence,false as verified from import_entries
        where source_id in (select id from vs) and (item_id is null or item_id in (select id from vi)) order by id`,
    milestones: `select * from vm order by id`,
    items: `select i.id,i.project_id,owner_id,assignee_id,title,description,kind,status,i.revision,a.id as anchor_id,
        g.id as agreement_id,candidate_id,accepted_id,delivered_id,published_id,round_id,updated_at,
        priority,tags,i.due_at,planned_release,m.id as milestone_id,archived_at
        from vi i left join va a on a.id=i.anchor_id left join (select id from vg) g on g.id=i.agreement_id
        left join (select id from vm) m on m.id=i.milestone_id order by i.id`,
    item_edges: `select item_id,target_id,relation,required,author_id,created_at from item_edges
        where item_id in (select id from vi) and target_id in (select id from vi) order by item_id,target_id`,
    anchors: `select id,document_id,revision,block_id,start_offset,end_offset,quote,context_hash from va where id in (
        select anchor_id from vi union all select anchor_id from item_source_history where item_id in (select id from vi)
        union all select anchor_id from vq union all select anchor_id from answers where question_id in (select id from vq)
        union all select anchor_id from decisions where question_id in (select id from vq)
        union all select anchor_id from item_comments where item_id in (select id from vi)) order by id`,
    item_source_history: `select item_id,item_revision,anchor_id from item_source_history where item_id in (select id from vi)
        and anchor_id in (select id from va) order by item_id,item_revision`,
    questions: `select q.id,item_id,item_revision,a.id as anchor_id,author_id,respondent_id,body,blocking,created_at
        from vq q left join va a on a.id=q.anchor_id order by q.id`,
    answers: `select r.id,question_id,item_revision,a.id as anchor_id,body,author_id,created_at from answers r
        left join va a on a.id=r.anchor_id where question_id in (select id from vq) order by r.id`,
    decisions: `select d.id,question_id,predecessor_id,a.id as anchor_id,body,author_id,created_at from decisions d
        left join va a on a.id=d.anchor_id where question_id in (select id from vq) order by d.id`,
    question_reviews: `select id,question_id,item_revision,decision_id,author_id,action,reason,created_at from question_reviews
        where question_id in (select id from vq) order by id`,
    alternatives: `select id,item_id,author_id,title,body,created_at from alternatives where item_id in (select id from vi) order by id`,
    choices: `select item_id,item_revision,alternative_id,decider_id,reason,created_at from choices where item_id in (select id from vi) order by item_id,item_revision`,
    item_comments: `select c.id,item_id,parent_id,c.question_id,a.id as anchor_id,candidate_id,location,mentions,author_id,body,created_at
        from item_comments c left join va a on a.id=c.anchor_id where item_id in (select id from vi) order by c.id`,
    agreements: `select g.id,item_id,version,status,author_id,acceptor_id,created_at,
        (select jsonb_object_agg(key,value) from jsonb_each(snapshot)
            where key in ('goal','description','scope','exclusions','preserve','endpoint','assigneeId','signerIds','independent','verifierId','publishTarget')) ||
        jsonb_build_object('sourceRevision',case when exists(
            select from vi i left join va a on a.id=i.anchor_id where i.id=g.item_id and i.anchor_id is not null and a.id is null
            union all select from item_source_history h left join va a on a.id=h.anchor_id where h.item_id=g.item_id and a.id is null
        ) then null else snapshot->'sourceRevision' end,'decisionIds',array(
            select d.id from jsonb_array_elements_text(snapshot->'decisionIds') with ordinality x(value,n)
            join decisions d on d.id=x.value::uuid join questions q on q.id=d.question_id and q.item_id=g.item_id order by x.n
        )) as snapshot from vg g order by g.id`,
    conditions: `select agreement_id,id,revision,ordinal,body,required,policy from conditions where agreement_id in (select id from vg) order by agreement_id,ordinal`,
    clauses: `select * from vc order by id`,
    condition_clauses: `select item_id,agreement_id,condition_id,clause_id from condition_clauses
        where agreement_id in (select id from vg) and clause_id in (select id from vc) order by agreement_id,condition_id,clause_id`,
    clause_assessments: `select id,item_id,agreement_id,condition_id,clause_id,document_id,old_revision,new_revision,applicant_id,decider_id,
        jsonb_build_object('before',difference->'before','after',difference->'after') as difference,
        reason,approved,decision_reason,decided_at,created_at from clause_assessments
        where agreement_id in (select id from vg) and clause_id in (select id from vc) order by id`,
    git_revisions: `select id,item_id,actor_id,checkout_id,baseline,commit_sha,digest,files,patch,created_at from git_revisions where item_id in (select id from vi) order by id`,
    git_events: `select id,item_id,revision_id,commit_sha,source,payload,created_at from git_events where item_id in (select id from vi) order by id`,
    revision_scopes: `select id,item_id,agreement_id,source_id,item_revision,author_id,first_line,last_line,reason,created_at
        from revision_scopes where agreement_id in (select id from vg) order by item_id,item_revision`,
    candidates: `select c.id,item_id,agreement_id,version,parent_id,author_id,body,digest,status,created_at,git_revision_id,revision_scope_id,restored_from,array(
        select json_build_object('decisionId',d.id,'change',x.value->>'change','evidence',x.value->>'evidence')
        from jsonb_array_elements(c.implementations) with ordinality x(value,n) join decisions d on d.id=(x.value->>'decisionId')::uuid
        join questions q on q.id=d.question_id and q.item_id=c.item_id order by x.n) as implementations
        from candidates c where agreement_id in (select id from vg) order by c.id`,
    candidate_materials: `select item_id,candidate_id,attachment_id from candidate_materials where attachment_id in (select id from vf) order by candidate_id,attachment_id`,
    candidate_sources: `select s.item_id,s.candidate_id,s.document_id,s.revision,r.digest,s.url,s.version from candidate_sources s
        left join document_revisions r using(document_id,revision) where item_id in (select id from vi)
        and (s.document_id is null or s.document_id in (select id from vd)) order by candidate_id,ordinal`,
    evidence: `select id,item_id,item_revision,agreement_id,candidate_id,condition_id,condition_revision,author_id,verdict,body,created_at,delegated_run_id,${dependencies("e")} from evidence e where agreement_id in (select id from vg) order by id`,
    review_rounds: `select id,item_id,item_revision,agreement_id,candidate_id,status,created_at,${dependencies("r")} from review_rounds r where agreement_id in (select id from vg) order by id`,
    round_evidence: `select round_id,candidate_id,condition_id,evidence_id,exception_id from round_evidence where round_id in
        (select id from review_rounds where agreement_id in (select id from vg)) order by round_id,condition_id`,
    quality_exceptions: `select id,item_id,agreement_id,candidate_id,condition_id,condition_revision,evidence_id,author_id,
        reason,follow_up,expires_at,created_at,generation=(select generation from installation) as current_generation from quality_exceptions where agreement_id in (select id from vg) order by id`,
    publication_approvals: `select p.id,p.item_id,p.candidate_id,p.round_id,p.author_id,p.target,p.digest,p.expires_at,p.created_at,p.withdrawn_at,
        case when p.status='pending' and (p.expires_at<=clock_timestamp() or p.generation<>t.generation) then 'unknown' else p.status end as status
        from publication_approvals p cross join installation t where p.item_id in (select id from vi) order by p.id`,
    recovered_publications: `select approval_id,round_id,receipt_id,outcome,recorded_at from recovered_publications h
        where h.outcome<>'unknown' and not exists(select from publication_receipts r where r.approval_id=h.approval_id and r.outcome<>'unknown')
        and h.approval_id in (select id from publication_approvals where item_id in (select id from vi)) order by approval_id`,
    publication_receipts: `select id,approval_id,author_id,identifier,evidence,outcome,reconciled,created_at from publication_receipts
        where approval_id in (select id from publication_approvals where item_id in (select id from vi)) order by id`,
    signatures: `select id,item_id,round_id,signer_id,verdict,reason,created_at from signatures where item_id in (select id from vi) order by id`,
    handoffs: `select id,item_id,item_revision,from_id,to_id,issuer_id,agreement_id,candidate_id,accepted_id,delivered_id,published_id,progress,blockers,next_step,created_at from vh order by id`,
    attachments: `select * from vf order by id`,
    receipts: `select id,actor_id,command,operation_id,resource_id,result->'revision' as revision,created_at from receipts
        where workspace_id=$1 and actor_id=$2 and resource_id in (
        select id from vd union all select id from vi union all select id from vf union all select id from vm union all select id from vc)
        and (command <> 'item.propose' or not exists (
            select from knowledge_instances k join agreements a on a.id=k.agreement_id
            join knowledge_templates t on t.id=k.template_id
            where k.operation_id=receipts.operation_id and a.item_id=receipts.resource_id and a.author_id=receipts.actor_id
            and not exists (select from vd where vd.id=t.document_id)
        )) order by id`,
    history: `select id,actor_id,command,resource_id,created_at,details->'revision' as revision from audit
        where workspace_id=$1 and resource_id in (select id from vd union all select id from vi union all select id from vf)
        and (command not in ('item.handoff','item.transferOwner') or details->>'handoffId' in (select id::text from vh)) order by id`,
};

export async function* snapshot(
    client: PoolClient,
    root: string,
    actorId: string,
    manifest: ExportManifest,
) {
    const params = [manifest.workspaceId, actorId, manifest.projectId];
    // A cursor bounds even long histories. Each JSON part is a complete
    // array; consumers concatenate the parts of each relation in path order.
    async function* pages<T extends Record<string, unknown>>(
        sql: string,
        size: number,
    ) {
        await client.query(
            `declare export_page no scroll cursor for ${scope}${sql}`,
            params,
        );
        for (;;) {
            const { rows } = await client.query<T>(
                `fetch forward ${size} from export_page`,
            );
            if (rows.length) yield rows;
            if (rows.length < size) break;
        }
        await client.query("close export_page");
    }
    for (const [name, sql] of Object.entries(tables)) {
        let part = 0;
        for await (const rows of pages<{ data: string }>(
            `select row_to_json(t)::text as data from (${sql}) t`,
            name === "git_revisions" ? 1 : 64,
        )) {
            const path = `data/${name}/${String(++part).padStart(8, "0")}.json`;
            yield* textFile(
                manifest,
                path,
                "[" + rows.map((row) => row.data).join(",\n") + "]",
            );
        }
    }
    const revisions = `select document_id,revision,title,body,digest,author_id,to_json(created_at) as created_at from document_revisions
        where document_id in (select id from vd) order by document_id,revision`;
    for await (const rows of pages<{
        document_id: string;
        revision: number;
        body: Body;
    }>(revisions, 4)) {
        for (const row of rows) {
            const base = `documents/${row.document_id}/${row.revision}`;
            yield* textFile(manifest, base + ".json", JSON.stringify(row));
            yield* textFile(manifest, base + ".md", markdown(row.body));
        }
    }
    for await (const rows of pages<{
        id: string;
        bytes: number;
        digest: string;
    }>("select id,bytes,digest from vf order by id", 64)) {
        for (const row of rows) yield* attachment(manifest, root, row);
    }
    yield* finish(manifest);
}

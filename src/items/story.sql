with authorized_documents as not materialized (
    select d.id from documents d
    where (not d.private or d.author_id=:userId::uuid) and (d.project_id is null or exists (
        select from projects p where p.id=d.project_id and p.archived_at is null and
            (not p.private or exists(select from project_members m where m.project_id=p.id and m.user_id=:userId::uuid))
    ))
)
select
    array(
        select json_build_object(
            'documentId', s.document_id, 'revision', s.revision, 'blockId', s.block_id,
            'start', s.start_offset, 'end', s.end_offset, 'quote', s.quote
        ) from item_source_history h join anchors s on s.id = h.anchor_id
        where h.item_id = i.id order by h.item_revision
    ) as "sourceHistory",
    array(
        select json_build_object(
            'id', q.id, 'body', q.body, 'authorId', q.author_id, 'respondentId', q.respondent_id,
            'blocking', q.blocking, 'createdAt', q.created_at, 'sourceRevision', qs.revision,
            'answers', array(
                select json_build_object('id', a.id, 'body', a.body, 'authorId', a.author_id, 'createdAt', a.created_at,
                    'itemRevision', nullif(a.item_revision, 0), 'sourceRevision', ans.revision)
                from answers a left join anchors ans on ans.id = a.anchor_id
                where a.question_id = q.id order by a.item_revision, a.id
            ),
            'decisions', array(
                with recursive chain as (
                    select d.*, 1 as ordinal from decisions d
                    where d.question_id = q.id and d.predecessor_id is null
                    union all
                    select d.*, c.ordinal + 1 from chain c join decisions d
                         on d.question_id = c.question_id and d.predecessor_id = c.id
                )
                select json_build_object('id', d.id, 'body', d.body, 'authorId', d.author_id,
                    'predecessorId', d.predecessor_id, 'sourceRevision', s.revision, 'createdAt', d.created_at)
                from chain d left join anchors s on s.id = d.anchor_id order by d.ordinal
            )
        ) from questions q left join anchors qs on qs.id = q.anchor_id
          where q.item_id = i.id order by q.item_revision, q.id
    ) as questions,
    array(
        select json_build_object(
            'id', a.id, 'version', a.version, 'snapshot', a.snapshot, 'status', a.status,
            'authorId', a.author_id, 'acceptorId', a.acceptor_id, 'createdAt', a.created_at,
            'conditions', array(
                select json_build_object('id', c.id, 'revision', c.revision, 'body', c.body, 'required', c.required,
                    'clauseIds', array(select l.clause_id from condition_clauses l
                         join clauses k on k.id=l.clause_id join authorized_documents ad on ad.id=k.document_id
                         where l.agreement_id=c.agreement_id and l.condition_id=c.id order by l.clause_id))
                from conditions c where c.agreement_id = a.id order by c.ordinal
            )
        ) from agreements a where a.item_id = i.id order by a.version
    ) as agreements,
    array(
        select json_build_object('id', c.id, 'version', c.version, 'body', c.body, 'authorId', c.author_id,
            'agreementId', c.agreement_id, 'parentId', c.parent_id, 'digest', c.digest, 'status', c.status,
            'implementations', c.implementations, 'createdAt', c.created_at,
            'git',(select json_build_object('id',g.id,'baseline',g.baseline,'commit',g.commit_sha,'digest',g.digest)
                    from git_revisions g where g.id=c.git_revision_id and g.item_id=c.item_id),
            'attachmentIds', array(select m.attachment_id from candidate_materials m where m.candidate_id=c.id order by m.attachment_id),
            'sources', array(
                select case when s.document_id is not null then json_build_object('kind','document','documentId',s.document_id,'revision',s.revision,'digest',r.digest)
                    else json_build_object('kind','link','url',s.url,'version',s.version) end
                from candidate_sources s left join document_revisions r using(document_id,revision)
                where s.candidate_id=c.id and (s.document_id is null or exists(select from authorized_documents ad where ad.id=s.document_id)) order by s.ordinal))
        from candidates c where c.item_id = i.id order by c.version
    ) as candidates,
    array(
        select json_build_object('id', e.id, 'candidateId', e.candidate_id, 'authorId', e.author_id,
            'conditionId', e.condition_id, 'conditionRevision', e.condition_revision,
            'itemRevision', nullif(e.item_revision, 0), 'verdict', e.verdict, 'body', e.body, 'createdAt', e.created_at)
        from evidence e where e.item_id = i.id order by e.item_revision, e.id
    ) as evidence,
    array(
        select json_build_object(
            'roundId', r.id, 'status', r.status, 'candidateId', r.candidate_id, 'agreementId', r.agreement_id,
            'evidence', array(
                select json_build_object('id', e.id, 'conditionId', e.condition_id, 'conditionRevision', e.condition_revision)
                from round_evidence re join evidence e on e.id = re.evidence_id
                join conditions c on c.id = re.condition_id and c.agreement_id = r.agreement_id
                where re.round_id = r.id order by c.ordinal
            ),
            'signatures', array(
                select json_build_object('signerId', s.signer_id, 'verdict', s.verdict,
                    'reason', s.reason, 'createdAt', s.created_at)
                from signatures s where s.round_id = r.id order by s.id
            )
        ) from review_rounds r where r.item_id = i.id order by r.item_revision, r.id
    ) as rounds,
    array(
        select json_build_object('id', h.id, 'actorId', h.actor_id, 'command', h.command, 'createdAt', h.created_at)
        from audit h where h.workspace_id = i.workspace_id and h.resource_id = i.id
            and h.actor_id is not null and h.command like 'item.%' order by (h.details->>'revision')::integer nulls first, h.id
    ) as history
from items i where i.id = :itemId::uuid

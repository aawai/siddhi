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
            'revoked', exists(select from delivery_revocations where agreement_id=a.id),
            'authorId', a.author_id, 'acceptorId', a.acceptor_id, 'createdAt', a.created_at,
            'conditions', array(
                select c.policy || jsonb_build_object('id', c.id, 'revision', c.revision, 'body', c.body, 'required', c.required,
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
            'revisionScopeId', c.revision_scope_id, 'restoredFrom', c.restored_from,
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
        select json_build_object('id', s.id, 'agreementId', s.agreement_id, 'sourceId', s.source_id,
            'authorId', s.author_id, 'reason', s.reason, 'createdAt', s.created_at,
            'range', case when s.first_line is not null then json_build_object('first', s.first_line, 'last', s.last_line) end)
        from revision_scopes s where s.item_id=i.id order by s.item_revision
    ) as "revisionScopes",
    array(
        select json_build_object('id', e.id, 'candidateId', e.candidate_id, 'authorId', e.author_id,
            'conditionId', e.condition_id, 'conditionRevision', e.condition_revision,
            'itemRevision', nullif(e.item_revision, 0), 'delegatedRunId', e.delegated_run_id, 'verdict', e.verdict, 'body', e.body, 'createdAt', e.created_at)
        from evidence e where e.item_id = i.id order by e.item_revision, e.id
    ) as evidence,
    array(
        select json_build_object(
            'roundId', r.id, 'status', r.status, 'candidateId', r.candidate_id, 'agreementId', r.agreement_id,
            'evidence', array(
                select jsonb_strip_nulls(jsonb_build_object('id', e.id, 'conditionId', e.condition_id, 'conditionRevision', e.condition_revision, 'exceptionId', re.exception_id))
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
    exists(select from publication_holds b where b.item_id=i.id) as "publicationHold",
    case when not exists(select from agreements g where g.id=i.agreement_id and g.snapshot->>'endpoint'='publish') then false
    when i.project_id is null then exists(
        select from members m where m.workspace_id=i.workspace_id and m.user_id=:userId::uuid and m.role='owner' and m.active
    ) else exists(select from projects p where p.id=i.project_id and p.owner_id=:userId::uuid) end as "canPublish",
    array(
        select json_build_object('id', x.id, 'agreementId', x.agreement_id, 'candidateId', x.candidate_id,
            'conditionId', x.condition_id, 'conditionRevision', x.condition_revision, 'evidenceId', x.evidence_id,
            'authorId', x.author_id, 'reason', x.reason, 'followUp', x.follow_up,
            'currentGeneration', x.generation=(select generation from installation),
            'expiresAt', x.expires_at, 'createdAt', x.created_at)
        from quality_exceptions x where x.item_id=i.id order by x.id
    ) as exceptions,
    array(
        select json_build_object('id', p.id, 'candidateId', p.candidate_id, 'roundId', p.round_id,
            'target', p.target, 'digest', p.digest, 'authorId', p.author_id,
            'expiresAt', p.expires_at, 'createdAt', p.created_at,
            'stale', p.status='revoked' or (p.status in ('pending','unknown') and
                (p.withdrawn_at is not null or p.expires_at<=clock_timestamp() or p.generation<>t.generation
                or exists(select from delivery_revocations where agreement_id=i.agreement_id)
                or exists(select from round_evidence re join quality_exceptions x on x.id=re.exception_id
                    where re.round_id=p.round_id and (x.expires_at<=clock_timestamp() or x.generation<>t.generation)))),
            'status', case when p.status='pending' and (p.expires_at<=clock_timestamp() or p.generation<>t.generation)
                then 'unknown' else p.status end,
            'recovered', (select json_build_object('receiptId', h.receipt_id, 'outcome', h.outcome,'recordedAt', h.recorded_at)
                from recovered_publications h where h.approval_id=p.id and h.outcome<>'unknown'
                and not exists(select from publication_receipts r where r.approval_id=p.id and r.outcome<>'unknown')),
            'receipts', array(select json_build_object('identifier', r.identifier, 'outcome', r.outcome,
                'authorId', r.author_id, 'createdAt', r.created_at, 'reconciled', r.reconciled, 'evidence', r.evidence)
                from publication_receipts r where r.approval_id=p.id order by r.id))
        from publication_approvals p cross join installation t where p.item_id=i.id order by p.id
    ) as publications,
    array(
        select json_build_object('id', h.id, 'actorId', h.actor_id, 'command', h.command, 'createdAt', h.created_at)
        from audit h where h.workspace_id = i.workspace_id and h.resource_id = i.id
            and h.actor_id is not null and h.command like 'item.%' order by (h.details->>'revision')::integer nulls first, h.id
    ) as history
from items i where i.id = :itemId::uuid

import type { PoolClient } from "pg";
import type {
    ClauseImpact,
    ImpactReport,
    Related,
    Trace,
} from "../../shared/clauses.ts";
import type { Item } from "../items/store.ts";
import { readBasis } from "./basis.ts";

export async function report(
    client: PoolClient,
    item: Item,
    actorId: string,
): Promise<ImpactReport> {
    const { links, restricted } = await readBasis(
        client,
        actorId,
        { itemId: item.id },
        false,
    );
    if (!links.length) return { links: [], restricted };
    const ids = [...new Set(links.map((l) => l.clauseId))];
    const { rows: assessments } = await client.query<
        ClauseImpact["assessments"][number] & {
            agreement_id: string;
            condition_id: string;
            clause_id: string;
        }
    >(
        `select agreement_id,condition_id,clause_id,id,applicant_id as "applicantId",new_revision as "newRevision",reason,
          difference->>'before' as before,difference->>'after' as after,to_json(created_at) as "createdAt",approved,
          decision_reason as "decisionReason",to_json(decided_at) as "decidedAt"
         from clause_assessments where item_id=$1 and clause_id=any($2::uuid[]) order by created_at,id`,
        [item.id, ids],
    );
    const { rows: traces } = await client.query<Trace>(
        `select b.agreement_id as "agreementId",b.condition_id as "conditionId",
        array(select id from candidates where agreement_id=b.agreement_id order by version) as "candidateIds",
        array(select id from evidence where item_id=$1 and agreement_id=b.agreement_id and condition_id=b.condition_id order by item_revision,id) as "evidenceIds",
        array(select r.id from review_rounds r join round_evidence e on r.id=e.round_id where r.item_id=$1 and r.agreement_id=b.agreement_id and e.condition_id=b.condition_id order by r.item_revision,r.id) as "roundIds"
        from (select distinct agreement_id,condition_id from condition_clauses where item_id=$1 and clause_id=any($2::uuid[])) b`,
        [item.id, ids],
    );
    // A hidden intermediate is not a bridge into a visible branch. Only active
    // and last accepted agreements propagate; retired drafts are history.
    const { rows: paths } = await client.query<
        Related & { clause_id: string; direct: boolean }
    >(
        `with recursive visible as not materialized (
        select i.id,i.title,i.accepted_id,i.agreement_id from items i
        where i.workspace_id=$1 and i.archived_at is null and (not i.private or i.owner_id=$2) and (i.project_id is null or exists (
            select from projects p where p.id=i.project_id and p.archived_at is null and (not p.private or exists (
                select from project_members m where m.project_id=p.id and m.user_id=$2))))),
        roots as (select b.clause_id,i.id,
            bool_or(a.approved is not true) as affected
            from condition_clauses b join visible i on i.id=b.item_id
            join clauses c on c.id=b.clause_id join documents d on c.document_id=d.id
            left join candidates accepted on accepted.id=i.accepted_id
            left join clause_assessments a on a.agreement_id=b.agreement_id and a.condition_id=b.condition_id and a.clause_id=b.clause_id and a.new_revision=d.revision and a.approved is distinct from false
            where b.clause_id=any($3::uuid[]) and b.agreement_id in (i.agreement_id,accepted.agreement_id)
            group by b.clause_id,i.id),
        impacted(clause_id,id) as (
            select clause_id,id from roots where affected union
            select u.clause_id,i.id from impacted u join item_edges e on e.target_id=u.id and e.required join visible i on i.id=e.item_id)
        select x.clause_id,i.id,i.title,i.accepted_id as "acceptedId",r.id is not null as direct from impacted x join visible i using(id)
        left join roots r on r.id=i.id and r.clause_id=x.clause_id where i.id<>$4 order by i.title,i.id`,
        [item.workspaceId, actorId, ids, item.id],
    );
    return {
        restricted,
        links: links.map(({ authorId, pending, ...link }) => {
            const { clauseId, conditionId, agreementId, state } = link;
            const trace = traces.find(
                (t) =>
                    t.agreementId === agreementId &&
                    t.conditionId === conditionId,
            )!;
            const history = assessments.flatMap(
                ({ clause_id, condition_id, agreement_id, ...review }) =>
                    clause_id === clauseId &&
                    condition_id === conditionId &&
                    agreement_id === agreementId
                        ? [review]
                        : [],
            );
            const shared: Related[] = [],
                downstream: Related[] = [];
            if (state !== "format" && state !== "current") {
                for (const { clause_id, direct, ...related } of paths) {
                    if (clause_id === clauseId)
                        (direct ? shared : downstream).push(related);
                }
            }
            return {
                ...trace,
                ...link,
                assessments: history,
                shared,
                downstream,
                canApply:
                    state === "review" &&
                    !pending &&
                    actorId === authorId &&
                    actorId !== link.deciderId,
                requestId:
                    state === "review" &&
                    pending &&
                    actorId === link.deciderId &&
                    actorId !== authorId
                        ? pending
                        : null,
            };
        }),
    };
}

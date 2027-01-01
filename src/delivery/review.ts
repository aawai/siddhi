import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import { requireDependencies } from "../graph/edges.ts";
import type { ItemCommand } from "../../shared/items.ts";
import type { Item } from "../items/store.ts";
import { forbidden, invalid, Rejection } from "../write.ts";

type Range = NonNullable<Extract<ItemCommand, { type: "return" }>["range"]>;

// The item lock serializes changes. Abandoning a draft, cancelling the item
// or invalidating a round must not release the most recent restriction.
export async function currentScope(client: PoolClient, item: Item) {
    const { rows } = await client.query<{
        id: string;
        source_id: string;
        first_line: number;
        last_line: number;
        author_id: string;
    }>(
        `select s.id,s.source_id,s.first_line,s.last_line,s.author_id from (
            select * from revision_scopes where item_id=$1 and agreement_id=$2 order by item_revision desc limit 1
        ) s where s.first_line is not null and not exists (
            select from candidates source join candidates accepted on accepted.item_id=source.item_id and accepted.version>source.version
            where source.id=s.source_id and accepted.id=$3
        )`,
        [item.id, item.agreementId, item.acceptedId],
    );
    return rows[0];
}

export async function grantRevision(
    client: PoolClient,
    item: Item,
    actorId: string,
    sourceId: string,
    range: Range | null,
    reason: string,
) {
    if (item.kind !== "standard") invalid("局部修订只适用于标准事项");
    const result = await client.query(
        `insert into revision_scopes(workspace_id,item_id,agreement_id,source_id,item_revision,author_id,first_line,last_line,reason)
         select workspace_id,item_id,agreement_id,id,$4,$5,$6,$7,$8 from candidates
         where item_id=$1 and agreement_id=$2 and id=$3
         and ($7::integer is null or $7<=cardinality(regexp_split_to_array(body,E'\\r\\n?|\\n')))`,
        [
            item.id,
            item.agreementId,
            sourceId,
            item.revision + 1,
            actorId,
            range?.first ?? null,
            range?.last ?? null,
            reason,
        ],
    );
    if (!result.rowCount) invalid("请核对修订来源和正文行号");
}

export function staleSignature(item: Item): never {
    throw new Rejection(409, "SIGNATURE_STALE", "验收依据已变化，请重新核对", {
        revision: item.revision,
    });
}
export async function invalidateRound(client: PoolClient, item: Item) {
    if (item.status !== "review") return;
    await client.query(
        "update review_rounds set status='invalidated' where id=$1 and status='pending'",
        [item.roundId],
    );
    await client.query(
        "update candidates set status='submitted' where id=$1 and status='review'",
        [item.candidateId],
    );
    item.roundId = null;
    item.status = "working";
}
// A candidate may have been submitted or sent for review before this rule
// existed. Compare immutable versions, including the receipts as a set: the
// agreement requires exactly one entry per decision, in any order.
export async function requireRevision(client: PoolClient, item: Item) {
    const returned = await client.query(
        `select from candidates c join candidates prior on prior.agreement_id=c.agreement_id
          where c.id=$1 and prior.version<c.version and prior.status='returned'
            and prior.body=c.body and prior.digest=c.digest and prior.implementations @> c.implementations limit 1`,
        [item.candidateId],
    );
    if (returned.rowCount)
        invalid(
            item.status === "review"
                ? "本版与退回稿相同，请先退回修改"
                : item.kind === "quick"
                  ? "请按退回理由修改处理结果后再提交"
                  : "请按退回理由修改正文或落地回执后再交稿",
        );
}
// All delivery writes hold the parent item lock through the audit and receipt.
// Read the last verdict per condition, never a previous pass superseded by a fail.
async function proof(client: PoolClient, item: Item, snapshot: string) {
    const { rows } = await client.query<{
        id: string | null;
        conditionId: string;
        conditionRevision: number;
        required: boolean;
        verdict: "pass" | "fail" | "review" | null;
        frozenId: string | null;
        exceptionId: string | null;
        frozenException: string | null;
        verified: boolean;
        matching: boolean | null;
    }>(
        // A shared descendant remains in scope through any included root. The
        // full snapshot has already been checked and locked by the caller;
        // projecting it can change breadth-first order, never member identity.
        `with recursive exclusions as (
            select x.condition_id,x.target_id from condition_exclusions x join item_edges edge
              on edge.item_id=x.item_id and edge.target_id=x.target_id and edge.created_at=x.edge_created_at
            where x.agreement_id=$3 and edge.required
         ), scoped as (select distinct condition_id from exclusions),
         reach(condition_id,id) as (
            select scoped.condition_id,edge.target_id from scoped cross join item_edges edge
            where edge.item_id=$5 and edge.required and not exists (
                select from exclusions x where x.condition_id=scoped.condition_id and x.target_id=edge.target_id)
            union select r.condition_id,edge.target_id from reach r join item_edges edge on edge.item_id=r.id where edge.required
         )
         select c.id as "conditionId",c.revision as "conditionRevision",c.required,
            e.id,e.verdict,case when scoped.condition_id is null then e.dependency_snapshot=$4::jsonb
              else jsonb_array_length(e.dependency_snapshot)=(select count(*) from reach where condition_id=c.id)
                and not exists (select from reach r left join jsonb_array_elements($4::jsonb) d on d->>'id'=r.id::text
                  where r.condition_id=c.id and (d is null or not e.dependency_snapshot @> jsonb_build_array(d)))
              end as matching,re.evidence_id as "frozenId",
            re.exception_id as "frozenException", x.id as "exceptionId",
            (a.snapshot->>'verifierId' is null or
              (e.author_id=(a.snapshot->>'verifierId')::uuid and e.author_id<>v.author_id)) as verified
         from conditions c join agreements a on a.id=c.agreement_id
         join candidates v on v.id=$1 and v.agreement_id=a.id
         left join scoped on scoped.condition_id=c.id
         left join lateral (select id,author_id,verdict,item_revision,dependency_snapshot from evidence where candidate_id=$1 and condition_id=c.id
             and condition_revision=c.revision
             order by item_revision desc,id desc limit 1) e
             -- A legacy singleton is unambiguous. Multiple pre-upgrade records
             -- have no reliable last verdict until someone verifies again.
             on e.item_revision > 0 or not exists (
                 select from evidence p where p.candidate_id=$1 and p.condition_id=c.id
                   and p.condition_revision=c.revision and p.id<>e.id
             )
         left join round_evidence re on re.round_id=$2 and re.condition_id=c.id
         left join quality_exceptions x on c.required and e.verdict='fail' and x.evidence_id=e.id
             and x.candidate_id=$1 and x.agreement_id=c.agreement_id and x.condition_id=c.id
             and x.condition_revision=c.revision and c.policy->>'category'='quality' and not (c.policy ? 'match')
             and c.policy->>'riskOwnerId'=x.author_id::text and x.expires_at>clock_timestamp()
             and x.generation=(select generation from installation)
         where c.agreement_id=$3 order by c.ordinal`,
        [item.candidateId, item.roundId, item.agreementId, snapshot, item.id],
    );
    return {
        checks: rows,
        passed:
            rows.some((c) => c.required) &&
            rows.every(
                (c) =>
                    (!c.id || (c.matching && c.verified)) &&
                    (!c.required || c.verdict === "pass" || !!c.exceptionId),
            ),
    };
}
// A signed round is historical evidence, not a release permit. Recheck its
// exact proof under the item lock on both approval and receipt.
export async function requireSignedProof(
    client: PoolClient,
    item: Item,
    actorId: string,
    signers: string[],
    digest: string,
) {
    const { rows } = await client.query<{ frozen: unknown }>(
        `select r.dependency_snapshot frozen from review_rounds r
         join candidates c on c.id=r.candidate_id and c.agreement_id=r.agreement_id
         where r.item_id=$1 and r.id=$2 and r.candidate_id=$3 and r.agreement_id=$4
            and c.digest=$5 and c.status='accepted' and r.status='signed'
            and not exists(select from unnest($6::uuid[]) signer(id) where not exists(
                select from signatures s where s.round_id=r.id and s.signer_id=signer.id and s.verdict='accepted'))`,
        [
            item.id,
            item.roundId,
            item.candidateId,
            item.agreementId,
            digest,
            signers,
        ],
    );
    if (!rows[0] || item.candidateId !== item.acceptedId) staleSignature(item);
    await requireRevision(client, item);
    const current = await requireDependencies(client, item, actorId, signers);
    if (!isDeepStrictEqual(current, rows[0].frozen)) staleSignature(item);
    const { checks, passed } = await proof(
        client,
        item,
        JSON.stringify(current),
    );
    if (
        !passed ||
        checks.some(
            (c) => c.id !== c.frozenId || c.exceptionId !== c.frozenException,
        )
    )
        staleSignature(item);
}
export async function beginReview(
    client: PoolClient,
    item: Item,
    snapshot: string,
) {
    await requireRevision(client, item);
    const { checks, passed } = await proof(client, item, snapshot);
    if (checks.some((c) => c.id && !c.matching))
        invalid("依赖版本已变化，请重新核对相关条件并提交验证证据");
    if (!passed) invalid("请逐条核对，必需条件都通过后再送验");
    const { rows } = await client.query<{ id: string }>(
        `insert into review_rounds(item_id,agreement_id,candidate_id,status,item_revision,dependency_snapshot) values($1,$2,$3,'pending',$4,$5) returning id`,
        [
            item.id,
            item.agreementId,
            item.candidateId,
            item.revision + 1,
            snapshot,
        ],
    );
    item.roundId = rows[0].id;
    await client.query(
        `insert into round_evidence(round_id,candidate_id,condition_id,evidence_id,exception_id)
        select $1,$2,c."conditionId",c.id,c."exceptionId" from jsonb_to_recordset($3::jsonb)
            c("conditionId" uuid,id uuid,"exceptionId" uuid) where c.id is not null`,
        [item.roundId, item.candidateId, JSON.stringify(checks)],
    );
    await client.query("update candidates set status='review' where id=$1", [
        item.candidateId,
    ]);
    item.status = "review";
}
export async function sign(
    client: PoolClient,
    item: Item,
    actorId: string,
    command: Extract<ItemCommand, { type: "accept" | "return" }>,
) {
    const { baseline } = command;
    if (
        baseline.agreementId !== item.agreementId ||
        baseline.candidateId !== item.candidateId ||
        baseline.roundId !== item.roundId
    )
        staleSignature(item);
    const { rows } = await client.query<{
        acceptor_id: string;
        endpoint: string;
        additional: string[] | null;
        independent: boolean | null;
        author_id: string;
        signed: string[];
        dependency_snapshot: unknown;
    }>(
        `select r.dependency_snapshot,a.acceptor_id,a.snapshot->>'endpoint' as endpoint,a.snapshot->'signerIds' as additional,
         (a.snapshot->>'independent')::boolean as independent,c.author_id,
         array(select signer_id from signatures where round_id=r.id and verdict='accepted') as signed
         from agreements a join candidates c on c.agreement_id=a.id
        join review_rounds r on r.candidate_id=c.id and r.agreement_id=a.id
        where a.item_id=$1 and a.id=$2 and c.id=$3 and r.id=$4
          and a.status='active' and c.status='review' and r.status='pending'`,
        [item.id, item.agreementId, item.candidateId, item.roundId],
    );
    if (!rows[0]) staleSignature(item);
    const { acceptor_id, additional, independent, author_id, signed } = rows[0];
    const remaining = new Set([acceptor_id, ...(additional ?? [])]);
    if (!remaining.has(actorId) || (independent && author_id === actorId))
        forbidden();
    for (const id of signed) remaining.delete(id);
    if (!remaining.delete(actorId)) invalid("你已签署本轮验收，不能重复签署");
    const accept = command.type === "accept";
    const frozen = rows[0].dependency_snapshot;
    if (accept) {
        await requireRevision(client, item);
        const current = await requireDependencies(
            client,
            item,
            actorId,
            signed,
        );
        if (!isDeepStrictEqual(current, frozen))
            throw new Rejection(
                409,
                "SIGNATURE_STALE",
                "依赖版本已更换，请重新提交并核对后再送验",
                { revision: item.revision },
            );
    }
    const { checks, passed } = await proof(
        client,
        item,
        JSON.stringify(frozen),
    );
    // A return records a reason against the exact frozen round. It must
    // remain possible even when a legacy verdict cannot support acceptance.
    if (accept && !passed) staleSignature(item);
    let index = 0;
    for (const check of checks) {
        if (
            accept &&
            (check.id !== check.frozenId ||
                check.exceptionId !== check.frozenException)
        )
            staleSignature(item);
        if (!check.frozenId) continue;
        const expected = baseline.evidence[index++];
        if (
            expected?.id !== check.frozenId ||
            (expected.exceptionId ?? null) !== check.frozenException ||
            expected.conditionId !== check.conditionId ||
            expected.conditionRevision !== check.conditionRevision
        )
            staleSignature(item);
    }
    if (!index || index !== baseline.evidence.length) staleSignature(item);
    if (!accept) {
        const prior =
            item.kind === "standard"
                ? await currentScope(client, item)
                : undefined;
        const range =
            command.range ??
            (prior && { first: prior.first_line, last: prior.last_line });
        if (range) {
            if (
                prior &&
                (range.first < prior.first_line || range.last > prior.last_line)
            )
                invalid("请先按原范围退回，再明确扩大授权");
            await grantRevision(
                client,
                item,
                actorId,
                baseline.candidateId,
                range,
                command.reason,
            );
        }
    }
    const verdict = accept ? "accepted" : "returned";
    await client.query(
        `insert into signatures(workspace_id,item_id,round_id,signer_id,verdict,reason)
        values($1,$2,$3,$4,$5,$6)`,
        [
            item.workspaceId,
            item.id,
            item.roundId,
            actorId,
            verdict,
            accept ? "" : command.reason,
        ],
    );
    if (accept && remaining.size) return;
    await client.query("update review_rounds set status=$2 where id=$1", [
        item.roundId,
        accept ? "signed" : "returned",
    ]);
    await client.query("update candidates set status=$2 where id=$1", [
        item.candidateId,
        verdict,
    ]);
    if (accept) {
        item.acceptedId = item.candidateId;
        if (rows[0].endpoint === "publish") item.status = "working";
        else {
            item.status = "done";
            item.deliveredId = item.candidateId;
        }
    } else {
        item.status = "working";
        item.roundId = null;
    }
}

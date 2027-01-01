import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import { requireDependencies } from "../graph/edges.ts";
import type { ItemCommand } from "../../shared/items.ts";
import type { Item } from "../items/store.ts";
import { forbidden, invalid, Rejection } from "../write.ts";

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
        matching: boolean | null;
    }>(
        `select c.id as "conditionId",c.revision as "conditionRevision",c.required,
            e.id,e.verdict,e.dependency_snapshot=$4::jsonb as matching,re.evidence_id as "frozenId" from conditions c
         left join lateral (select id,verdict,item_revision,dependency_snapshot from evidence where candidate_id=$1 and condition_id=c.id
             and condition_revision=c.revision
             order by item_revision desc,id desc limit 1) e
             -- A legacy singleton is unambiguous. Multiple pre-upgrade records
             -- have no reliable last verdict until someone verifies again.
             on e.item_revision > 0 or not exists (
                 select from evidence p where p.candidate_id=$1 and p.condition_id=c.id
                   and p.condition_revision=c.revision and p.id<>e.id
             )
         left join round_evidence re on re.round_id=$2 and re.condition_id=c.id
         where c.agreement_id=$3 order by c.ordinal`,
        [item.candidateId, item.roundId, item.agreementId, snapshot],
    );
    return {
        checks: rows,
        passed:
            rows.some((c) => c.required) &&
            rows.every(
                (c) =>
                    (!c.id || c.matching) &&
                    (!c.required || c.verdict === "pass"),
            ),
    };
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
        `insert into round_evidence(round_id,candidate_id,condition_id,evidence_id)
        select $1,candidate_id,condition_id,id from evidence where id=any($2::uuid[])`,
        [item.roundId, checks.flatMap((e) => (e.id ? [e.id] : []))],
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
        additional: string[] | null;
        independent: boolean | null;
        author_id: string;
        signed: string[];
        dependency_snapshot: unknown;
    }>(
        `select r.dependency_snapshot,a.acceptor_id,a.snapshot->'signerIds' as additional,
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
        if (accept && check.id !== check.frozenId) staleSignature(item);
        if (!check.frozenId) continue;
        const expected = baseline.evidence[index++];
        if (
            expected?.id !== check.frozenId ||
            expected.conditionId !== check.conditionId ||
            expected.conditionRevision !== check.conditionRevision
        )
            staleSignature(item);
    }
    if (!index || index !== baseline.evidence.length) staleSignature(item);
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
        item.status = "done";
        item.acceptedId = item.candidateId;
        item.deliveredId = item.candidateId;
    } else {
        item.status = "working";
        item.roundId = null;
    }
}

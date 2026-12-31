import type { PoolClient } from "pg";
import type { Baseline, ItemCommand } from "../../shared/items.ts";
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
// All delivery writes hold the parent item lock through the audit and receipt.
// Read the last verdict per condition, never a previous pass superseded by a fail.
async function proof(client: PoolClient, item: Item) {
    const { rows } = await client.query<
        Baseline["evidence"][number] & {
            required: boolean;
            verdict: "pass" | "fail" | "review" | null;
            frozenId: string | null;
        }
    >(
        `select c.id as "conditionId",c.revision as "conditionRevision",c.required,
            e.id,e.verdict,re.evidence_id as "frozenId" from conditions c
         left join lateral (select id,verdict from evidence where candidate_id=$1 and condition_id=c.id
             and condition_revision=c.revision order by id desc limit 1) e on true
         left join round_evidence re on re.round_id=$2 and re.condition_id=c.id
         where c.agreement_id=$3 order by c.ordinal`,
        [item.candidateId, item.roundId, item.agreementId],
    );
    if (
        !rows.some((c) => c.required) ||
        rows.some((c) => c.required && c.verdict !== "pass")
    )
        return null;
    return rows.filter((c) => c.id);
}
export async function beginReview(client: PoolClient, item: Item) {
    const evidence = await proof(client, item);
    if (!evidence) invalid("请逐条核对，必需条件都通过后再送验");
    const { rows } = await client.query<{ id: string }>(
        `insert into review_rounds(item_id,agreement_id,candidate_id,status) values($1,$2,$3,'pending') returning id`,
        [item.id, item.agreementId, item.candidateId],
    );
    item.roundId = rows[0].id;
    await client.query(
        `insert into round_evidence(round_id,candidate_id,condition_id,evidence_id)
        select $1,candidate_id,condition_id,id from evidence where id=any($2::uuid[])`,
        [item.roundId, evidence.map((e) => e.id)],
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
    const { rows } = await client.query<{ acceptor_id: string }>(
        `select a.acceptor_id from agreements a join candidates c on c.agreement_id=a.id
        join review_rounds r on r.candidate_id=c.id and r.agreement_id=a.id
        where a.item_id=$1 and a.id=$2 and c.id=$3 and r.id=$4
          and a.status='active' and c.status='review' and r.status='pending'`,
        [item.id, item.agreementId, item.candidateId, item.roundId],
    );
    if (!rows[0]) staleSignature(item);
    if (rows[0].acceptor_id !== actorId) forbidden();
    const current = await proof(client, item);
    if (
        !current ||
        current.length !== baseline.evidence.length ||
        current.some((e, i) => {
            const expected = baseline.evidence[i];
            return (
                e.id !== e.frozenId ||
                e.id !== expected.id ||
                e.conditionId !== expected.conditionId ||
                e.conditionRevision !== expected.conditionRevision
            );
        })
    )
        staleSignature(item);
    const accept = command.type === "accept";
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

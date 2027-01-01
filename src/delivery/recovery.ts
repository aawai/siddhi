import type { PoolClient } from "pg";
import { failure } from "../database/storage.ts";

type Fact = {
    approval_id: string;
    round_id: string;
    receipt_id: string | null;
    outcome: "unknown" | "failed" | "success";
    recorded_at: string;
};

// The selected snapshot can predate approvals, their authors and even the
// items. Carry only opaque IDs and dispositions across that boundary. A
// previous recovery may itself have selected an even earlier snapshot.
const local = `select p.id as approval_id,p.round_id,r.id as receipt_id,
    coalesce(r.outcome,'unknown') as outcome,coalesce(r.created_at,p.created_at) as recorded_at
    from publication_approvals p left join lateral (
        select id,outcome,created_at from publication_receipts where approval_id=p.id
        order by (outcome<>'unknown') desc limit 1
    ) r on true`;

export async function matchDeliveries(
    old: PoolClient,
    stage: PoolClient,
    epoch: number,
) {
    const {
        rows: [tables],
    } = await old.query<{ authority: boolean; ledger: boolean }>(`select
        to_regclass('public.delivery_revocations') is not null as authority,
        to_regclass('public.recovered_publications') is not null as ledger`);
    if (!tables.authority) return;
    const cuts = await old.query<{ id: string }>(
        `select agreement_id as id from delivery_revocations
        union select jsonb_array_elements_text(outcome->'missingAgreements')::uuid from execution_recovery where epoch=$1`,
        [epoch],
    );
    const ids = cuts.rows.map((c) => c.id);
    const missing = await stage.query<{ id: string }>(
        `with cuts as (select unnest($1::uuid[]) as id),
        applied as (insert into delivery_revocations(agreement_id) select id from cuts join agreements using(id) on conflict do nothing)
        select id from cuts where not exists(select from agreements g where g.id=cuts.id) order by id`,
        [ids],
    );
    const facts =
        await old.query<Fact>(`select distinct on (approval_id) approval_id,round_id,receipt_id,outcome,recorded_at::text
        from (${local} ${tables.ledger ? "union all select approval_id,round_id,receipt_id,outcome,recorded_at from recovered_publications" : ""}) f
        order by approval_id,(outcome<>'unknown') desc,receipt_id nulls last`);
    for (let i = 0; i < facts.rows.length; i += 250) {
        const batch = facts.rows.slice(i, i + 250);
        const recorded = await stage.query(
            `insert into recovered_publications as h select * from jsonb_populate_recordset(null::recovered_publications,$1::jsonb)
            on conflict(approval_id) do update set receipt_id=case when h.outcome='unknown' then excluded.receipt_id else h.receipt_id end,
                outcome=case when h.outcome='unknown' then excluded.outcome else h.outcome end,
                recorded_at=case when h.outcome='unknown' then excluded.recorded_at else h.recorded_at end
            where h.round_id=excluded.round_id and (h.outcome='unknown' or excluded.outcome='unknown' or h.outcome=excluded.outcome)`,
            [JSON.stringify(batch)],
        );
        if (recorded.rowCount !== batch.length)
            throw failure("PUBLICATION_IDENTITY_MISMATCH");
    }
    await restoreHolds(old, stage);
    const divergent =
        await stage.query(`select from recovered_publications h join publication_approvals p on p.id=h.approval_id
        left join publication_receipts r on r.approval_id=p.id and r.outcome<>'unknown'
        where h.round_id<>p.round_id or (h.outcome<>'unknown' and r.outcome<>h.outcome) limit 1`);
    if (divergent.rowCount) throw failure("PUBLICATION_IDENTITY_MISMATCH");
    // Close only externally resolved grants. Never move the delivered pointer,
    // synthesize a signature, or require a successor to read a private item.
    const closed =
        await stage.query(`update publication_approvals p set status='revoked'
        from recovered_publications h where h.approval_id=p.id and h.outcome<>'unknown' and p.status in ('pending','unknown')`);
    // A possible external effect after a signed snapshot with no approval in
    // it must not allow the same signature to authorize a second publication.
    const held =
        await stage.query(`insert into delivery_revocations(agreement_id)
        select distinct r.agreement_id from recovered_publications h join review_rounds r on r.id=h.round_id
        where h.outcome<>'failed' and not exists(select from publication_approvals p where p.id=h.approval_id)
        on conflict do nothing`);
    return {
        missingAgreements: missing.rows.map((r) => r.id),
        closedPublications: closed.rowCount!,
        heldPublications: held.rowCount!,
    };
}

// Imported approvals can be newer than the item, project or whole workspace.
// Only carry the original IDs, never private contents or person details.
async function restoreHolds(old: PoolClient, stage: PoolClient) {
    const inherited = (
        await old.query(
            "select where to_regclass('public.publication_holds') is not null",
        )
    ).rowCount;
    const { rows } =
        await old.query(`select p.id as approval_id,p.item_id,i.project_id,i.private
        from publication_approvals p join items i on i.id=p.item_id where p.status in ('pending','unknown')
        ${inherited ? "union select approval_id,item_id,project_id,private from publication_holds" : ""}`);
    // A matching local approval already supplies the ordinary reconciliation
    // UI and withdrawal guard. Do not create a second way to settle that one.
    await stage.query(`delete from publication_holds b where exists(select from recovered_publications h
        where h.approval_id=b.approval_id and h.outcome<>'unknown')
        or exists(select from publication_approvals p where p.id=b.approval_id)`);
    if (rows.length)
        await stage.query(
            `insert into publication_holds(approval_id,item_id,project_id,private)
        select x.approval_id,x.item_id,x.project_id,x.private from jsonb_populate_recordset(null::publication_holds,$1::jsonb) x
        join recovered_publications h using(approval_id)
        where h.outcome='unknown' and not exists(select from publication_approvals p where p.id=x.approval_id)
        on conflict do nothing`,
            [JSON.stringify(rows)],
        );
}

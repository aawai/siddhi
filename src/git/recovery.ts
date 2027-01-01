import type { PoolClient } from "pg";
import { failure } from "../database/storage.ts";

// Do not import confirmation rights, post-snapshot membership, titles or
// credentials. A digest can block dispatch even when the item is missing.
const localFacts = `select g.id as approval_id,g.actor_id,g.item_id,g.checkout_id,c.digest as checkout_digest,
    encode(sha256(convert_to(g.repository,'UTF8')),'hex') as repository_digest,g.branch,g.revision,g.status,
        g.baseline,c.ref as source_ref,i.workspace_id,i.project_id,i.private
    from git_branch_approvals g join git_checkouts c on c.id=g.checkout_id join items i on i.id=g.item_id where g.status<>'pending'`;

const inherited = `select h.approval_id,h.actor_id,h.item_id,h.checkout_id,h.checkout_digest,h.repository_digest,h.branch,h.revision,h.status,
    h.baseline,h.source_ref,h.workspace_id,h.project_id,h.private from recovered_git_branches h`;

export async function matchBranches(
    old: PoolClient,
    stage: PoolClient,
    trusted: boolean,
) {
    const {
        rows: [tables],
    } = await old.query<{
        local: boolean;
        inherited: boolean;
    }>(`select to_regclass('public.git_branch_approvals') is not null as local,
        to_regclass('public.recovered_git_branches') is not null as inherited`);
    if (tables.local !== tables.inherited)
        throw failure("BRANCH_IDENTITY_MISMATCH");
    if (!tables.local) return { branchesFrozen: !trusted, heldBranches: 0 };
    // Cross-check dispatch accounting in both directions. Missing evidence
    // cannot be taken as proof that the external effect never happened.
    const broken = await old.query(`select where exists(
        select from audit a left join git_branch_approvals g on g.id=a.resource_id and g.actor_id=a.actor_id and g.consumption_id=a.operation_id
        where a.command='git.branch.confirm' and g.id is null
    ) or exists(
        select from git_branch_approvals g where g.status<>'pending' and not exists(
            select from audit a where a.command='git.branch.confirm' and a.resource_id=g.id and a.actor_id=g.actor_id and a.operation_id=g.consumption_id
            and a.details->'approval'->>'branch'=g.branch and a.details->'approval'->>'repository'=g.repository
            and a.details->'approval'->>'checkoutId'=g.checkout_id::text and a.details->'approval'->>'baseline'=g.baseline)
    ) or exists(select from execution_recovery r join installation i on r.epoch=i.generation where r.outcome->>'branchesFrozen'='true')`);
    const facts =
        await old.query(`select distinct on (approval_id) * from (${localFacts}
        union all ${inherited}) f order by approval_id,(status='unknown')`);
    for (let i = 0; i < facts.rows.length; i += 250) {
        const batch = facts.rows.slice(i, i + 250);
        const result = await stage.query(
            `insert into recovered_git_branches as r
            select * from jsonb_populate_recordset(null::recovered_git_branches,$1::jsonb)
            on conflict(approval_id) do update set status=case when r.status='unknown' then excluded.status else r.status end
            where r.item_id=excluded.item_id and r.checkout_id=excluded.checkout_id and r.checkout_digest=excluded.checkout_digest
            and r.actor_id=excluded.actor_id and r.repository_digest=excluded.repository_digest and r.branch=excluded.branch and r.revision=excluded.revision
            and r.baseline=excluded.baseline and r.source_ref=excluded.source_ref and r.workspace_id=excluded.workspace_id
            and r.project_id is not distinct from excluded.project_id and r.private=excluded.private
            and (r.status='unknown' or excluded.status='unknown' or r.status=excluded.status)`,
            [JSON.stringify(batch)],
        );
        if (result.rowCount !== batch.length)
            throw failure("BRANCH_IDENTITY_MISMATCH");
    }
    const conflict =
        await stage.query(`select from recovered_git_branches r join git_branch_approvals g on g.id=r.approval_id join git_checkouts c on c.id=g.checkout_id
        where r.item_id<>g.item_id or r.actor_id<>g.actor_id or r.checkout_id<>g.checkout_id or r.checkout_digest<>c.digest or r.revision<>g.revision
        or r.branch<>g.branch or r.repository_digest<>encode(sha256(convert_to(g.repository,'UTF8')),'hex')
        or (g.status in ('created','blocked') and r.status<>'unknown' and r.status<>g.status) limit 1`);
    if (conflict.rowCount) throw failure("BRANCH_IDENTITY_MISMATCH");
    await stage.query(`update git_branch_approvals g set status=r.status from recovered_git_branches r
        where g.id=r.approval_id and g.status='unknown' and r.status<>'unknown'`);
    const {
        rows: [{ held }],
    } = await stage.query<{ held: number }>(
        "select count(*)::int as held from recovered_git_branches where status in ('unknown','created')",
    );
    return {
        branchesFrozen: !trusted || !!broken.rowCount,
        heldBranches: held,
    };
}

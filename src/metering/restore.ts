import type { Pool, PoolClient } from "pg";
import type { PathScope } from "../../shared/execution.ts";
import { type JournalRecord } from "../../shared/metering.ts";
import { Rejection, transaction } from "../write.ts";
import { failure } from "../database/storage.ts";
import { verifyJournal } from "./journal.ts";
import type { Meter } from "./budgets.ts";
import { revokeDeliveries } from "../execution/revocation.ts";
import { matchDeliveries } from "../delivery/recovery.ts";
import { matchBranches } from "../git/recovery.ts";

type FrozenVersion = {
    id: string;
    workspace_id: string;
    key: string;
    version: number;
};
type HeldScope = { action_id: string; item_id: string; paths: PathScope };
export type RecoveryOutcome = {
    added: number;
    changed: number;
    disabledNodes: string[];
    disabledCapabilities: string[];
    registeredVersions?: FrozenVersion[];
    missingAgreements?: string[];
    closedPublications?: number;
    heldPublications?: number;
    branchesFrozen?: boolean;
    heldBranches?: number;
    roleChanges?: { workspaceId: string; userId: string; role: string }[];
    revokedUsers: string[];
    previousGeneration: number;
    previousSystemId: string | null;
    withheld: number;
    heldActions?: string[];
    missingScopes?: HeldScope[];
    successorGrants?: { projectId: string; userId: string }[];
};

// Called on the disposable copy while still in safe mode. No application
// outbox entry may be produced here, including for a cancellation.
export async function freezeExecution(client: PoolClient) {
    // A rollback restores configuration and history, not permission to use
    // an upstream. Old secrets can never be resent by enabling the switch.
    await client.query(
        "update model_controls set enabled=false,generation=generation+1",
    );
    await client.query("delete from model_origins where allow");
    await client.query(
        "update model_providers set enabled=false,anonymous=false,secret=null,revision=revision+1,last_error='恢复后须重新授权'",
    );
    await client.query(
        "update model_catalog set enabled=false,is_default=false,revision=revision+1",
    );
    await client.query(
        `update execution_nodes set disabled_at=clock_timestamp() where disabled_at is null`,
    );
    await client.query(
        `update execution_approvals set state='denied',reason='恢复代次已切换',revision=revision+1,decided_at=clock_timestamp() where state in ('approved','pending')`,
    );
    await client.query(`with frozen as (
        update execution_runs set state='review',
            revision=revision+1, auth_generation=auth_generation+case when state='stopping' then 0 else 1 end,expires_at=null
        where state in ('queued','claimed','running','waiting','stopping') returning id,revision,state,action_id
    ), noted as (
        insert into execution_events(run_id,revision,kind,payload)
        select id,revision,'recovery',jsonb_build_object('reason','旧队列已停发，须核对领取及外部副作用') from frozen
    ) update execution_actions a set state=f.state,revision=a.revision+1 from frozen f where a.id=f.action_id`);
    await client.query(
        "update execution_actions set state='stopped',revision=revision+1 where state='waiting'",
    );
}

type OldOrder = {
    id: string;
    operation_id: string;
    run_id: string;
    auth_generation: number;
    workspace_id: string;
    project_id: string | null;
    request_digest: string;
    state: JournalRecord["state"];
    reserved_micros: string;
    actual_micros: string | null;
    fingerprint: string;
    revision: number;
};
function consistent(row: OldOrder, entry: JournalRecord | undefined) {
    return (
        !!entry &&
        entry.orderId === row.id &&
        entry.operationId === row.operation_id &&
        entry.runId === row.run_id &&
        entry.authGeneration === row.auth_generation &&
        entry.workspaceId === row.workspace_id &&
        entry.projectId === row.project_id &&
        entry.requestDigest === row.request_digest &&
        entry.state === row.state &&
        entry.reservedMicros === Number(row.reserved_micros) &&
        entry.actualMicros ===
            (row.actual_micros === null ? null : Number(row.actual_micros))
    );
}
export async function compareJournal(
    client: PoolClient,
    db: Meter,
    orders?: OldOrder[],
) {
    let evidence;
    try {
        evidence = await verifyJournal(client, db);
    } catch (error) {
        if (error instanceof Rejection && error.code === "JOURNAL_UNTRUSTED")
            return null;
        throw error;
    }
    const current =
        orders ??
        (
            await client.query<OldOrder>(
                `select id,operation_id,run_id,auth_generation,workspace_id,project_id,request_digest,state,reserved_micros,actual_micros from execution_orders`,
            )
        ).rows;
    if (
        current.length !== evidence.latest.size ||
        current.some((row) => !consistent(row, evidence.latest.get(row.id)))
    )
        return null;
    return { sequence: evidence.sequence, checksum: evidence.checksum };
}

// A second restore can start from a safe, unapproved staging copy. It is
// not evidence of an account revocation or that a command never ran. Carry
// the IDs from the last serving installation only until manual access resumes.
type Authority = {
    users: string[];
    roles: {
        workspace_id: string;
        user_id: string;
        role: "owner" | "member";
    }[];
    projects: { project_id: string; user_id: string }[];
    owners: { id: string; owner_id: string }[];
    disabledNodes: string[];
    disabledCapabilities: string[];
    registeredVersions: FrozenVersion[];
    neverClaimed: string[];
    claims: (HeldScope & { generation: number; unreviewed: boolean })[];
};
type Tables = {
    orders: boolean;
    nodes: boolean;
    access: boolean;
    basis: boolean;
    legacy: boolean;
    safe: boolean;
};
async function lastServing(
    old: PoolClient,
    tables: Tables,
    epoch: number,
): Promise<Authority | null> {
    if (tables.safe) {
        if (!tables.basis) return null;
        return (
            (
                await old.query<{ authority: Authority | null }>(
                    "select authority from execution_recovery where epoch=$1",
                    [epoch],
                )
            ).rows[0]?.authority ?? null
        );
    }
    if (!tables.access) return null;
    const previous = tables.basis
        ? (
              await old.query<{ outcome: RecoveryOutcome; pending: boolean }>(
                  "select outcome,reviewed_at is null as pending from execution_recovery where epoch=$1",
                  [epoch],
              )
          ).rows[0]
        : undefined;
    const ids = async (sql: string) =>
        (await old.query<{ id: string }>(sql)).rows.map((r) => r.id);
    return {
        users: await ids("select id from accounts where disabled_at is null"),
        roles: (
            await old.query(
                "select workspace_id,user_id,role from members where active",
            )
        ).rows,
        projects: (
            await old.query("select project_id,user_id from project_members")
        ).rows,
        owners: (await old.query("select id,owner_id from projects")).rows,
        disabledNodes: tables.nodes
            ? await ids(
                  "select id from execution_nodes where disabled_at is not null order by id",
              )
            : [],
        disabledCapabilities: tables.nodes
            ? [
                  ...new Set([
                      ...(previous?.outcome.disabledCapabilities ?? []),
                      ...(await ids(
                          "select id from execution_capabilities where disabled_at is not null",
                      )),
                  ]),
              ].sort()
            : [],
        // Registration is immutable by (workspace, key, version), even if a
        // chosen point predates the registration and has no row for that ID.
        registeredVersions: tables.nodes
            ? (
                  await old.query<FrozenVersion>(
                      `select id,workspace_id,key,version from execution_capabilities
             union select * from jsonb_to_recordset($1::jsonb) x(id uuid,workspace_id uuid,key text,version integer)`,
                      [
                          JSON.stringify(
                              previous?.outcome.registeredVersions ?? [],
                          ),
                      ],
                  )
              ).rows
            : [],
        // A current review can come from a newer snapshot than all of its
        // local events. If the row is absent, retain only its write scope.
        claims: tables.nodes
            ? [
                  ...(
                      await old.query<
                          Authority["claims"][number]
                      >(`select a.id as action_id,a.item_id,a.plan->'paths' as paths,
            coalesce(c.generation,0) as generation,a.state='review' as unreviewed
            from execution_actions a left join (
                select r.action_id,max(r.generation) as generation from execution_runs r
                join execution_events e on e.run_id=r.id where e.kind='claim' group by r.action_id
            ) c on c.action_id=a.id where a.state='review' or c.action_id is not null`)
                  ).rows,
                  ...(previous?.pending
                      ? (previous.outcome.missingScopes ?? [])
                      : []
                  ).map((s) => ({ ...s, generation: 0, unreviewed: true })),
              ]
            : [],
        neverClaimed: tables.nodes
            ? await ids(`select r.id from execution_runs r where r.state in ('queued','stopped')
            and not exists(select from execution_actions a where a.id=r.action_id and a.state='review')
            and not exists(select from execution_runs later join execution_events e on e.run_id=later.id and e.kind='claim'
                where later.action_id=r.action_id and later.generation>=r.generation)`)
            : [],
    };
}
async function applyAuthority(stage: PoolClient, authority: Authority) {
    const dropped = await stage.query<{ id: string }>(
        "update accounts set disabled_at=clock_timestamp() where disabled_at is null and not (id=any($1::uuid[])) returning id",
        [authority.users],
    );
    // A later transfer to a snapshot member is not a membership revocation.
    // Only current roles on existing memberships are eligible for approval.
    const roles = JSON.stringify(authority.roles);
    const removed = await stage.query<{ workspaceId: string; userId: string }>(
        `update members m set active=false where active and (exists(select from accounts a where a.id=m.user_id and a.disabled_at is not null)
        or not exists(select from jsonb_to_recordset($1::jsonb) g(workspace_id uuid,user_id uuid) where g.workspace_id=m.workspace_id and g.user_id=m.user_id)) returning workspace_id as "workspaceId", user_id as "userId"`,
        [roles],
    );
    const changed = await stage.query<{
        workspaceId: string;
        userId: string;
        role: string;
    }>(
        `update members m set role=g.role from jsonb_to_recordset($1::jsonb) g(workspace_id uuid,user_id uuid,role text)
        where m.active and g.workspace_id=m.workspace_id and g.user_id=m.user_id and g.role<>m.role
        returning m.workspace_id as "workspaceId",m.user_id as "userId",m.role`,
        [roles],
    );
    const grants = await stage.query<{
        workspaceId: string;
        projectId: string;
        userId: string;
    }>(
        `delete from project_members m where not exists(select from jsonb_to_recordset($1::jsonb) g(project_id uuid,user_id uuid) where g.project_id=m.project_id and g.user_id=m.user_id)
        or not exists(select from members x where x.user_id=m.user_id and x.workspace_id=m.workspace_id and x.active) returning workspace_id as "workspaceId",project_id as "projectId",user_id as "userId"`,
        [JSON.stringify(authority.projects)],
    );
    await revokeDeliveries(stage, [
        ...dropped.rows.map((row) => ({ userId: row.id })),
        ...removed.rows,
        ...grants.rows,
    ]);
    // If the private project changed hands after the backup, only the
    // verified successor's new grant is eligible for explicit CLI approval.
    const added = await stage.query<{ projectId: string; userId: string }>(
        `insert into project_members(workspace_id,project_id,user_id)
        select p.workspace_id,p.id,g.owner_id from projects p
        join jsonb_to_recordset($1::jsonb) g(id uuid,owner_id uuid) on g.id=p.id and g.owner_id<>p.owner_id
        join members m on m.workspace_id=p.workspace_id and m.user_id=g.owner_id and m.active
        join jsonb_to_recordset($2::jsonb) a(project_id uuid,user_id uuid) on a.project_id=p.id and a.user_id=g.owner_id
        where p.private on conflict do nothing returning project_id as "projectId",user_id as "userId"`,
        [JSON.stringify(authority.owners), JSON.stringify(authority.projects)],
    );
    await stage.query(
        `update projects p set owner_id=g.owner_id from jsonb_to_recordset($1::jsonb) g(id uuid,owner_id uuid)
        where p.id=g.id and p.owner_id<>g.owner_id and exists(select from members m where m.workspace_id=p.workspace_id and m.user_id=g.owner_id and m.active
        and (not p.private or exists(select from project_members a where a.project_id=p.id and a.user_id=m.user_id)))`,
        [JSON.stringify(authority.owners)],
    );
    await stage.query(
        `update execution_capabilities c set disabled_at=clock_timestamp() where disabled_at is null and
         (id=any($1::uuid[]) or exists(select from jsonb_to_recordset($2::jsonb) x(id uuid,workspace_id uuid,key text,version integer)
             where x.workspace_id=c.workspace_id and x.key=c.key and x.version=c.version and x.id<>c.id))`,
        [
            authority.disabledCapabilities,
            JSON.stringify(authority.registeredVersions),
        ],
    );
    return {
        revokedUsers: dropped.rows.map((row) => row.id),
        roleChanges: changed.rows,
        successorGrants: added.rows,
    };
}
async function settleUnclaimed(stage: PoolClient, ids: string[]) {
    if (!ids.length) return;
    await stage.query(
        `with stopped as (
        update execution_runs r set state='stopped',revision=revision+1
        where r.id=any($1::uuid[]) and r.state='review' and exists(select from execution_events e where e.run_id=r.id and e.revision=r.revision and e.kind='recovery')
        and not exists(select from execution_orders o where o.action_id=r.action_id)
        returning id,action_id,revision
    ), noted as (
        insert into execution_events(run_id,revision,kind,payload)
        select id,revision,'recovery.unclaimed',jsonb_build_object('reason','已核对旧库，未领取的运行停止派发') from stopped
    ) update execution_actions a set state='stopped',revision=a.revision+1 from stopped s where a.id=s.action_id`,
        [ids],
    );
}

// A waiting action may have been promoted after the backup. Likewise a
// previously stopped action may already have a later attempt. Preserve its
// write scope, not credentials or a synthetic run. The local review names
// each such action explicitly after all outstanding orders are accounted for.
// Keep only the write scope if this point predates the action itself. A switch
// back to a newer snapshot must not discard evidence of an outstanding claim.
async function holdLateActions(stage: PoolClient, authority: Authority | null) {
    const rows = await stage.query<{
        id: string;
        item_id: string | null;
        paths: PathScope;
    }>(
        `with current as (
        select a.id,coalesce(max(r.generation),0) as generation
        from execution_actions a left join execution_runs r on r.action_id=a.id
        where a.state in ('review','failed','stopped') group by a.id
    ), late as (
        select * from jsonb_to_recordset($1::jsonb) l(action_id uuid,item_id uuid,paths jsonb,generation integer,unreviewed boolean)
    ), held as (
    update execution_actions a set state='review',revision=a.revision+1 from current c
    where c.id=a.id and not exists(select from execution_runs r where r.action_id=c.id and r.state='review')
        and (exists(select from late l where l.action_id=c.id and (l.unreviewed or l.generation>c.generation))
          or exists(select from execution_orders o where o.action_id=c.id and o.actual_micros is null)
          or a.state='review'
          or (c.generation=0 and not $2::boolean)) returning a.id
    ) select id,null::uuid as item_id,null::jsonb as paths from held
    union all select action_id,item_id,paths from late l where not exists(select from execution_actions a where a.id=l.action_id)`,
        [JSON.stringify(authority?.claims ?? []), !!authority],
    );
    const missingScopes: HeldScope[] = [];
    for (const row of rows.rows)
        if (row.item_id)
            missingScopes.push({
                action_id: row.id,
                item_id: row.item_id,
                paths: row.paths,
            });
    return { heldActions: rows.rows.map((r) => r.id).sort(), missingScopes };
}

// The source pool here is opened only AFTER the application's pool has
// drained. Its transaction is read-only. These exact PG files are subsequently
// renamed to pgdata.before-N and frozen; a crash before this commit cannot
// make a replacement eligible to switch.
export async function matchRetired(
    source: Pool,
    copy: Pool,
    db: Meter,
    previousSystemId: string,
) {
    await transaction(
        source,
        async (old) =>
            transaction(copy, async (stage) => {
                const next = db.generation + 1;
                const target = await stage.query(
                    "select from installation where id=$1 and generation=$2 and safe_mode for update",
                    [db.id, next],
                );
                if (!target.rowCount)
                    throw failure("INVALID_RECOVERY_GENERATION");
                const tables = (
                    await old.query<Tables>(`select to_regclass('public.execution_orders') is not null as orders,
                    to_regclass('public.execution_nodes') is not null as nodes,to_regclass('public.project_members') is not null as access,
                    exists(select from information_schema.columns where table_schema='public' and table_name='execution_recovery' and column_name='authority') as basis,
                    to_regclass('public.metering_journal') is null and not exists(select from __reylo_migrations where name like '%execution_approvals_and_orders.sql') as legacy,
                    safe_mode as safe from installation`)
                ).rows[0];
                const authority = await lastServing(old, tables, db.generation);
                const { revokedUsers, roleChanges, successorGrants } = authority
                    ? await applyAuthority(stage, authority)
                    : {
                          revokedUsers: [],
                          roleChanges: [],
                          successorGrants: [],
                      };
                if (!authority)
                    await stage.query(
                        "update execution_capabilities set disabled_at=clock_timestamp() where disabled_at is null",
                    );
                const previous = tables.orders
                    ? (
                          await old.query<OldOrder>(
                              "select * from execution_orders order by id",
                          )
                      ).rows
                    : [];
                const pending = await stage.query<OldOrder>(
                    "select id,operation_id,fingerprint,revision from execution_orders",
                );
                const snapshot = new Map(
                    pending.rows.map((row) => [row.id, row]),
                );
                let evidence = tables.orders
                    ? await compareJournal(old, db, previous)
                    : // An administrative restore can precede the first metering
                      // migration. Require an empty copy AND empty physical journal.
                      tables.legacy && !snapshot.size
                      ? await compareJournal(
                            stage,
                            { ...db, generation: next },
                            [],
                        )
                      : null;
                const oldHead = tables.orders
                    ? (await old.query("select blocked from metering_journal"))
                          .rows[0]
                    : null;
                if (oldHead?.blocked) evidence = null;
                let changed = 0,
                    added = 0;
                for (const row of previous) {
                    const original = snapshot.get(row.id);
                    if (!original) added++;
                    else {
                        if (
                            original.operation_id !== row.operation_id ||
                            original.fingerprint !== row.fingerprint ||
                            original.revision > row.revision
                        )
                            throw failure("ORDER_IDENTITY_MISMATCH");
                        if (original.revision !== row.revision) changed++;
                        snapshot.delete(row.id);
                    }
                }
                if (snapshot.size) evidence = null;
                // Later jobs may belong to a workspace, capability or even a user that
                // did not exist at the recovery point. Import financial facts only;
                // never fabricate the missing actor, authority, action or run.
                for (let at = 0; at < previous.length; at += 250) {
                    await stage.query(
                        `insert into execution_orders
                select * from jsonb_populate_recordset(null::execution_orders,$1::jsonb)
                on conflict(id) do update set state=excluded.state,revision=excluded.revision,
                    actual_micros=excluded.actual_micros,dispatched_at=excluded.dispatched_at,usage=excluded.usage,proof=excluded.proof,updated_at=excluded.updated_at`,
                        [JSON.stringify(previous.slice(at, at + 250))],
                    );
                }
                await stage.query("update execution_orders set recovered=true");
                if (!evidence) {
                    await stage.query(
                        `update execution_orders set state='unknown',actual_micros=null,revision=revision+1,proof='缺少可核验的独立流水，整条通道已冻结'`,
                    );
                }
                await stage.query(
                    `insert into metering_journal(sequence,checksum,blocked) values($1,$2,$3) on conflict(singleton) do update
            set sequence=excluded.sequence,checksum=excluded.checksum,blocked=excluded.blocked`,
                    [
                        evidence?.sequence ?? 0,
                        evidence?.checksum ?? "0".repeat(64),
                        evidence ? null : "JOURNAL_UNTRUSTED",
                    ],
                );
                if (authority)
                    await settleUnclaimed(stage, authority.neverClaimed);
                const withheld = (
                    await stage.query(
                        "select count(*)::int as n from execution_orders where actual_micros is null",
                    )
                ).rows[0].n;
                const outcome: RecoveryOutcome = {
                    added,
                    changed,
                    disabledNodes: authority?.disabledNodes ?? [],
                    disabledCapabilities: authority?.disabledCapabilities ?? [],
                    roleChanges,
                    ...(await holdLateActions(stage, authority)),
                    ...(await matchDeliveries(old, stage, db.generation)),
                    ...(await matchBranches(
                        old,
                        stage,
                        !!evidence && !!authority,
                    )),
                    successorGrants,
                    revokedUsers,
                    registeredVersions: authority?.registeredVersions ?? [],
                    previousGeneration: db.generation,
                    previousSystemId,
                    withheld,
                };
                await stage.query(
                    "insert into execution_recovery(epoch,verified,outcome,authority) values($1,$2,$3,$4)",
                    [next, !!evidence, outcome, authority],
                );
                await stage.query(
                    `insert into audit(command,resource_id,details) values('recovery.orders',$1,$2)`,
                    [
                        db.id,
                        {
                            epoch: next,
                            verified: !!evidence,
                            added,
                            changed,
                            withheld,
                        },
                    ],
                );
            }),
        true,
    );
}

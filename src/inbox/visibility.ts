import type { PoolClient } from "pg";
import { authorized, sessionEpoch, type RequestContext } from "../api.ts";
import { workspaceAccess } from "../identity/access.ts";
import { fingerprint } from "../write.ts";
import { failedAt } from "./dispatch.ts";

// $1 and $2 are always the authorized workspace and current account.
const project = (alias: "i" | "d") => `(${alias}.project_id is null or exists (
    select from projects p where p.id=${alias}.project_id and p.workspace_id=$1 and p.archived_at is null
    and (not p.private or exists(select from project_members pm where pm.project_id=p.id and pm.user_id=$2))))`;
export const visibleItem = `i.workspace_id=$1 and i.archived_at is null and (not i.private or i.owner_id=$2) and ${project("i")}`;
export const visibleDocument = `d.workspace_id=$1 and (not d.private or d.author_id=$2) and ${project("d")}`;

// A new request, its answer, revocation or expiry changes this set. A pure
// heartbeat does not. Use transaction time in both the list and the stamp.
export const pendingRequest = `join execution_actions a on a.item_id=i.id join execution_runs r on r.action_id=a.id
    join execution_events e on e.run_id=r.id and e.kind='ask' and not e.isolated
    where i.owner_id=$2 and i.status in ('pending','working','review') and r.state='waiting' and not r.answered
        and r.expires_at>now() and r.deadline>now()`;

// Project grants, visits and read marks can change without advancing the
// visible event cursor. Bind them to the same repeatable-read snapshot.
// Compute accessible source documents independently of the event row. A
// correlated EXISTS here scans the whole item list once per historic save.
const visibility = `with visible_items as materialized (
    select i.id,i.owner_id,i.anchor_id,i.status,i.project_id,i.round_id from items i where ${visibleItem}
), changed_sources as (
    select d.id from visible_items i join anchors src on src.id=i.anchor_id
    join documents d on d.id=src.document_id and d.revision<>src.revision
    where i.owner_id=$2 and i.status in ('pending','working','review')
    and i.project_id is not distinct from d.project_id and ${visibleDocument}
), visited_documents as (
    select d.id from recent_visits v join documents d on d.id=v.document_id
    where v.user_id=$2 and v.workspace_id=$1 and ${visibleDocument}
)`;
const relevant = `a.workspace_id=$1 and (
    ((a.command like 'item.%' or (a.command='personal.follow' and a.actor_id=$2))
        and a.resource_id in (select id from visible_items))
    or (a.command like 'document.%' and a.resource_id in (select id from visited_documents))
    or (a.command='document.save' and a.resource_id in (select id from changed_sources)))`;

async function watermark(
    client: PoolClient,
    params: string[],
    owner: boolean,
    failure: string | null,
) {
    const {
        rows: [state],
    } = await client.query<{
        cursor: string;
        grants: string[];
        visible: string | null;
        channels: string | null;
        requests: string | null;
        revocations: string | null;
        expired: string | null;
        reads: string;
        visited: string | null;
    }>(
        `${visibility} select coalesce((select e.seq from inbox_events e join outbox o on o.id=e.outbox_id
            join installation using (generation) join audit a on a.id=o.audit_id
            where ${relevant} order by e.seq desc limit 1),0) as cursor,
        array(select p.id::text||':'||(p.owner_id=$2)::text from projects p where p.workspace_id=$1 and p.archived_at is null
             and (not p.private or exists(select from project_members pm where pm.project_id=p.id and pm.user_id=$2)) order by p.id) grants,
        (select bit_xor(hashtextextended(id::text,0)) from visible_items) visible,
        (select bit_xor(hashtextextended(s.refreshed_id::text,0)) from signal_channels s join installation using(generation)
            where s.workspace_id=$1 and s.user_id=$2 and (s.project_id is null or s.project_id in (
                select p.id from projects p where p.workspace_id=$1 and p.archived_at is null
                and (not p.private or exists(select from project_members pm where pm.project_id=p.id and pm.user_id=$2))))) channels,
        (select bit_xor(hashtextextended(e.id::text,0)) from visible_items i ${pendingRequest}) requests,
        (select bit_xor(hashtextextended(g.id::text,0)) from delivery_revocations v join agreements g on g.id=v.agreement_id
            join visible_items i on i.id=g.item_id where g.status in ('draft','pending','active')) revocations,
        (select bit_xor(hashtextextended(x.id::text,0)) from quality_exceptions x join round_evidence e on e.exception_id=x.id
            join visible_items i on i.round_id=e.round_id where i.status in ('working','review') and x.expires_at<=now()) expired,
        (select count(*) from inbox_reads where user_id=$2) reads,
        (select max(visited_at)::text from recent_visits where workspace_id=$1 and user_id=$2) visited`,
        params,
    );
    const delivery = owner
        ? (
              await client.query<{ pending: number; lagMs: number }>(
                  `${visibility} select count(*)::int pending,
        greatest(0, floor(extract(epoch from clock_timestamp()-min(o.created_at))*1000))::float8 as "lagMs"
        from outbox o join installation using (generation) join audit a on a.id=o.audit_id
        where o.dispatched_at is null and ${relevant}`,
                  params,
              )
          ).rows[0]
        : undefined;
    return {
        cursor: state.cursor,
        stamp: fingerprint([
            state,
            owner,
            owner && failure,
            delivery && delivery.lagMs >= 2000,
        ]),
        delivery: delivery && { ...delivery, failedAt: failure },
    };
}

export function snapshot<T>(
    c: RequestContext,
    workspaceId: string,
    load: (client: PoolClient, params: string[]) => Promise<T>,
) {
    return authorized(c, async (client, { id }) => {
        const { role } = await workspaceAccess(client, workspaceId, id);
        const params = [workspaceId, id];
        const state = await watermark(
            client,
            params,
            role === "owner",
            failedAt(c.get("db").pool),
        );
        return {
            epoch: sessionEpoch(c),
            ...state,
            ...(await load(client, params)),
        };
    });
}

import type { PoolClient } from "pg";
import { messageCursor, messageFeed } from "../../shared/signals.ts";
import { projectAccess, workspaceAccess } from "../identity/access.ts";
import { eventFields, eventSource, related } from "../inbox/notifications.ts";
import { Rejection, sha256 } from "../write.ts";
import { currentChannel, eventTopic } from "./scope.ts";

export function denied(): never {
    throw new Rejection(401, "MESSAGE_REQUIRED", "消息凭据无效或已过期");
}

// Neither the global sequence nor a high-water mark crosses this boundary.
// A cursor only refers to an event the same channel can still receive.
const deliverable = `${eventSource}
    and i.project_id is not distinct from $3::uuid
    and a.created_at>=(select issued_at from signal_channels where id=$4)
    and (case when $5='related' then ${related} else ($5=${eventTopic}) end)`;

export async function receive(
    client: PoolClient,
    token: string,
    after: string | undefined,
) {
    const digest = sha256(token);
    const {
        rows: [scope],
    } = await client.query<{
        workspace_id: string;
        user_id: string;
        project_id: string | null;
    }>(
        "select workspace_id,user_id,project_id from signal_channels where token_hash=$1",
        [digest],
    );
    if (!scope) denied();
    const {
        workspace_id: workspace,
        user_id: user,
        project_id: project,
    } = scope;
    if (project) {
        if (
            (await projectAccess(client, project, user, true)).workspaceId !==
            workspace
        )
            denied();
    } else await workspaceAccess(client, workspace, user, true);
    const {
        rows: [grant],
    } = await client.query<{ id: string; topic: string; refreshed_id: string }>(
        `
    select s.id,s.topic,s.refreshed_id from signal_channels s join installation using(generation)
    where s.token_hash=$1 and not safe_mode and s.expires_at>clock_timestamp() and ${currentChannel}
    for share of s,installation`,
        [digest],
    );
    if (!grant) denied();
    let previous: string | null = null;
    if (after !== undefined) {
        const cursor = messageCursor.safeParse(after);
        if (
            !cursor.success ||
            !cursor.data.startsWith(grant.refreshed_id + ".")
        )
            denied();
        previous = cursor.data.split(".")[1];
    }
    const params = [workspace, user, project, grant.id, grant.topic, previous];
    // Follow/unfollow, item edits and assignment all lock the item. Acquire the
    // same locks, then re-evaluate relevance under a fresh READ COMMITTED snapshot
    // before projecting any title, hash or cursor. Never page using hidden rows.
    const window = `with boundary as (select case when $6::uuid is null then 0 else (
    select e.seq ${deliverable} and e.outbox_id=$6) end as cursor)`;
    const locked = await client.query<{ id: string }>(
        `${window}
    select p.event as id from items x join (
        (select i.id,e.outbox_id event ${deliverable}
            and e.seq>(select cursor from boundary) order by e.seq limit 50)
        union all select i.id,e.outbox_id ${deliverable} and e.outbox_id=$6
    ) p on x.id=p.id order by x.id for share of x`,
        params,
    );
    if (!locked.rowCount) return { entries: [], cursor: null };
    const { rows } = await client.query<{
        event: string;
        id: string;
        title: string;
        at: string;
        label: string;
        hash: string | null;
    }>(
        `${window}
    select e.outbox_id as event,i.id,i.title,to_json(a.created_at) as at,${eventFields} ${deliverable}
    and e.seq>(select cursor from boundary) and e.outbox_id=any($7::uuid[])
    order by e.seq limit 50`,
        [...params, locked.rows.map((row) => row.id)],
    );
    if (
        !(
            await client.query(
                "select from signal_channels where id=$1 and expires_at>clock_timestamp()",
                [grant.id],
            )
        ).rowCount
    )
        denied();
    const last = rows.at(-1)?.event ?? previous;
    return messageFeed.parse({
        entries: rows.map(({ id, title, at, label, hash }) => ({
            id,
            title,
            at,
            label,
            hash,
        })),
        cursor: last ? grant.refreshed_id + "." + last : null,
    });
}

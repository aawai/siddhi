import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { channelResult, type SignalCommand } from "../../shared/signals.ts";
import { projectAccess, workspaceAccess } from "../identity/access.ts";
import { applyOnce, invalid, notFound, Rejection, sha256 } from "../write.ts";
import { currentChannel, grantTag } from "./scope.ts";

function changed(): never {
    throw new Rejection(
        409,
        "CHANNEL_CHANGED",
        "订阅或连接已变化，请刷新核对。",
    );
}

export async function changeChannel(
    client: PoolClient,
    workspaceId: string,
    actorId: string,
    change: SignalCommand,
) {
    const { projectId, topic, operationId, action, revision } = change;
    await workspaceAccess(client, workspaceId, actorId, true);
    const project =
        projectId && (await projectAccess(client, projectId, actorId, true));
    if (project && project.workspaceId !== workspaceId) notFound();
    const scope = [workspaceId, actorId, projectId, topic];
    let token: string | null = null;
    const receipt = await applyOnce(
        client,
        { workspaceId, actorId, command: "signals.channel", operationId },
        change,
        async (id) => {
            const prior = await client.query(
                `select from signal_channels s join installation using(generation)
    where s.workspace_id=$1 and s.user_id=$2 and s.id=$3 and ${currentChannel} for share of s`,
                [workspaceId, actorId, id],
            );
            if (!prior.rowCount) notFound();
        },
        async () => {
            // A first write has no row to lock yet. Serialize only this account and filter.
            await client.query(
                "select pg_advisory_xact_lock(hashtextextended($1,1))",
                [scope.join(":")],
            );
            const {
                rows: [row],
            } = await client.query<{
                id: string;
                revision: number;
                subscribed: boolean;
                active: boolean;
            }>(
                `
    select s.id,s.revision,s.subscribed_at is not null and ${currentChannel} as subscribed,
        s.expires_at>clock_timestamp() and ${currentChannel} as active
    from signal_channels s join installation using(generation) where not safe_mode and
    s.workspace_id=$1 and s.user_id=$2 and s.project_id is not distinct from $3::uuid and s.topic=$4 for update of s`,
                scope,
            );
            if (
                (row?.revision ?? 0) !== revision ||
                (row?.id ?? null) !== change.channelId
            )
                changed();
            const fence = await client.query(
                `select from (select $3::uuid as id) p where ${grantTag}=$4::text`,
                [workspaceId, actorId, projectId, change.grantTag],
            );
            if (!fence.rowCount) changed();
            if (action === "subscribe" || action === "unsubscribe") {
                if (topic === "related")
                    invalid("与我相关的通知由处理关系和关注决定。");
                if (!!row?.subscribed === (action === "subscribe")) changed();
            } else if (action === "issue") {
                if (topic !== "related" && !row?.subscribed)
                    invalid("请先订阅所选主题。");
                if (row?.active) invalid("请先撤销当前连接。");
                token = randomBytes(32).toString("base64url");
            } else if (!row?.active) changed();
            const {
                rows: [result],
            } = await client.query<{ id: string; revision: number }>(
                `
    insert into signal_channels as s (workspace_id,user_id,project_id,topic,private_grant,generation,
        subscribed_at,token_hash,issued_at,expires_at)
    select $1::uuid,$2::uuid,$3::uuid,$4::text,$5::uuid,generation,
        case when $6='subscribe' or ($6='issue' and $4<>'related') then clock_timestamp() end,
        $7,case when $6='issue' then clock_timestamp() end,
        case when $6='issue' then clock_timestamp()+$8::int*interval '1 hour' end
    from installation where not safe_mode
    on conflict(workspace_id,user_id,generation,project_id,topic) do update set
        revision=s.revision+1,refreshed_id=excluded.refreshed_id,
        subscribed_at=case when $6 in ('revoke','issue') then s.subscribed_at else excluded.subscribed_at end,
        token_hash=excluded.token_hash,issued_at=excluded.issued_at,expires_at=excluded.expires_at
    returning id,revision`,
                [
                    ...scope,
                    project && project.private ? projectId : null,
                    action,
                    token ? sha256(token) : null,
                    action === "issue" ? change.hours : null,
                ],
            );
            if (!result) notFound();
            return {
                ...result,
                details: {
                    action,
                    projectId,
                    topic,
                    ...(action === "issue" ? { hours: change.hours } : {}),
                },
            };
        },
    );
    // applyOnce stores only a receipt; a retry never reissues the secret.
    return channelResult.parse({ receipt, token });
}

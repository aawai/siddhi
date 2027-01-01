import type { PoolClient } from "pg";
import { workspaceAccess } from "../identity/access.ts";
import { Rejection, audit, forbidden } from "../write.ts";
import { storageUsage } from "../../shared/attachments.ts";

// The quota is workspace-wide. Never expose aggregate private usage to
// members (including owners) through the statistics endpoint.
export async function usage(
    client: PoolClient,
    workspaceId: string,
    userId: string,
) {
    await workspaceAccess(client, workspaceId, userId);
    const { rows } = await client.query(
        `select w.storage_quota::float8 quota,
        coalesce(sum(f.bytes) filter(where f.digest is not null),0)::float8 used,
        coalesce(sum(f.bytes) filter(where f.digest is null),0)::float8 reserved
        from workspaces w left join (
            select a.* from attachments a
            left join items i on i.id=a.item_id left join documents d on d.id=a.document_id
            left join projects p on p.id=coalesce(i.project_id,d.project_id)
            where a.workspace_id=$1 and a.cancelled_at is null
            and (a.digest is not null or (a.owner_id=$2 and a.generation=(select generation from installation)))
            and (not coalesce(i.private,d.private) or coalesce(i.owner_id,d.author_id)=$2)
            and i.archived_at is null and p.archived_at is null and (p.id is null or not p.private
                or exists(select from project_members pm where pm.project_id=p.id and pm.user_id=$2))
        ) f on f.workspace_id=w.id where w.id=$1 group by w.id`,
        [workspaceId, userId],
    );
    return storageUsage.parse(rows[0]);
}
export async function lockQuota(client: PoolClient, workspaceId: string) {
    await client.query(
        "select pg_advisory_xact_lock(hashtextextended('storage:' || $1,0))",
        [workspaceId],
    );
}
export async function requireCapacity(
    client: PoolClient,
    workspaceId: string,
    bytes: number,
) {
    await lockQuota(client, workspaceId);
    const { rowCount } = await client.query(
        `select from workspaces w where w.id=$1 and w.storage_quota >= $2::bigint +
        (select coalesce(sum(bytes),0) from attachments where workspace_id=w.id and cancelled_at is null
         and (digest is not null or generation=(select generation from installation)))`,
        [workspaceId, bytes],
    );
    if (!rowCount)
        throw new Rejection(
            422,
            "QUOTA_EXCEEDED",
            "空间存储额度不足，请联系空间所有者",
        );
}
export async function setQuota(
    client: PoolClient,
    workspaceId: string,
    actorId: string,
    quota: number,
) {
    await workspaceAccess(client, workspaceId, actorId);
    await lockQuota(client, workspaceId);
    const member = await workspaceAccess(client, workspaceId, actorId, true);
    if (member.role !== "owner") forbidden();
    const { rowCount } = await client.query(
        "update workspaces set storage_quota=$2 where id=$1 and storage_quota<>$2",
        [workspaceId, quota],
    );
    if (rowCount)
        await audit(client, {
            workspaceId,
            actorId,
            resourceId: workspaceId,
            command: "storage.quota",
            details: { quota },
        });
    return usage(client, workspaceId, actorId);
}

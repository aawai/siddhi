import type { PoolClient } from "pg";
import { notFound } from "../write.ts";

export type Principal = { id: string; handle: string; localOwner: boolean };

export async function currentActor(
    client: PoolClient,
    sessionHash: string | undefined,
    mode: "read" | "write" | "logout" = "read",
) {
    if (!sessionHash) return null;
    // A receipt check must not queue behind the original request. Both hold
    // the session against revocation; logout alone needs to delete its row.
    const lock =
        mode === "read"
            ? ""
            : mode === "logout"
              ? "for share of a for update of s"
              : "for share of a,s";
    const { rows } = await client.query<Principal>(
        `select a.id,a.handle,a.local_owner as "localOwner"
        from accounts a join sessions s on a.id=s.user_id join installation i using (generation)
        where s.token_hash=$1 and s.expires_at>clock_timestamp() and a.disabled_at is null and not i.safe_mode
        ${lock}`,
        [sessionHash],
    );
    return rows[0] ?? null;
}
export async function workspaceAccess(
    client: PoolClient,
    workspaceId: string,
    userId: string,
    lock = false,
) {
    const { rows } = await client.query<{
        role: "owner" | "member";
        personal: boolean;
    }>(
        `select m.role,w.personal_owner is not null as personal
        from accounts a join members m on a.id=m.user_id join workspaces w on w.id=m.workspace_id
        where m.workspace_id=$1 and m.user_id=$2 and m.active and a.disabled_at is null
        and (w.personal_owner is null or w.personal_owner=m.user_id)
        ${lock ? "for share of a,m,w" : ""}`,
        [workspaceId, userId],
    );
    return rows[0] ?? notFound();
}
export async function projectAccess(
    client: PoolClient,
    projectId: string,
    userId: string,
    lock = false,
) {
    const { rows } = await client.query<{
        id: string;
        workspaceId: string;
        ownerId: string;
        private: boolean;
        name: string;
    }>(
        `select id,workspace_id as "workspaceId",owner_id as "ownerId",private,name
        from projects where id=$1 and archived_at is null ${lock ? "for share" : ""}`,
        [projectId],
    );
    const project = rows[0] ?? notFound();
    await workspaceAccess(client, project.workspaceId, userId, lock);
    if (project.private) {
        const grant = await client.query(
            `select from project_members where project_id=$1 and user_id=$2 ${lock ? "for share" : ""}`,
            [projectId, userId],
        );
        if (!grant.rowCount) notFound();
    }
    return project;
}

export type ResourceScope = {
    workspaceId: string;
    projectId: string | null;
    private: boolean;
    authorId: string;
};
export async function resourceAccess(
    client: PoolClient,
    scope: ResourceScope,
    userId: string,
    lock = false,
) {
    if (scope.private && scope.authorId !== userId) notFound();
    if (!scope.projectId) {
        await workspaceAccess(client, scope.workspaceId, userId, lock);
        return;
    }
    if (
        (await projectAccess(client, scope.projectId, userId, lock))
            .workspaceId !== scope.workspaceId
    )
        notFound();
}

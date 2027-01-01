import type { PoolClient } from "pg";
import { revokeAssignments } from "../execution/revocation.ts";
import { projectAccess, workspaceAccess } from "../identity/access.ts";
import { applyOnce, forbidden, invalid, notFound } from "../write.ts";
import { lockMembershipChange, requireTransferred } from "./departure.ts";

type Change = { operationId: string } & (
    | { command: "identity.addOwner"; toId: string }
    | { command: "identity.transferProject"; projectId: string; toId: string }
    | { command: "identity.leaveTeam" }
);

async function leave(client: PoolClient, workspaceId: string, actorId: string) {
    await requireTransferred(client, actorId, workspaceId);
    await client.query(
        "update members set active=false,role='member' where workspace_id=$1 and user_id=$2",
        [workspaceId, actorId],
    );
    await client.query(
        "delete from project_members where workspace_id=$1 and user_id=$2",
        [workspaceId, actorId],
    );
    await client.query(
        `update invitations set revoked_at=clock_timestamp() where workspace_id=$1 and issuer_id=$2 and used_by is null and revoked_at is null`,
        [workspaceId, actorId],
    );
    await revokeAssignments(client, actorId, workspaceId, null);
    // Sign out every device without disabling login to other spaces.
    await client.query("delete from sessions where user_id=$1", [actorId]);
}

async function moveProject(
    client: PoolClient,
    workspaceId: string,
    actorId: string,
    projectId: string,
    toId: string,
) {
    // An assignment may hold the project while waiting for our account.
    // Check access first, then never wait in the opposite order.
    const current = await projectAccess(client, projectId, actorId);
    if (current.workspaceId !== workspaceId) notFound();
    if (current.ownerId !== actorId) forbidden();
    const { rowCount } = await client.query(
        "select from projects where workspace_id=$1 and id=$2 and archived_at is null for no key update skip locked",
        [workspaceId, projectId],
    );
    if (!rowCount) invalid("项目正在变更，请刷新后重试");
    await projectAccess(client, projectId, actorId, true);
    await projectAccess(client, projectId, toId, true);
    // Only the item owner can read a private item. Transferring the project
    // before reconciliation would leave no authorized receipt recorder.
    const unsettled = await client.query(
        `select from publication_approvals p join items i on i.id=p.item_id
        where i.project_id=$1 and i.private and p.status in ('pending','unknown')
        union all select from publication_holds where project_id=$1 and private limit 1`,
        [projectId],
    );
    if (unsettled.rowCount)
        invalid("请先核对项目内私有事项的发布回执，再移交项目");
    await client.query("update projects set owner_id=$1 where id=$2", [
        toId,
        projectId,
    ]);
    await client.query(
        `update publication_approvals p set status='unknown',withdrawn_at=clock_timestamp() from items i
         where i.id=p.item_id and i.project_id=$1 and p.author_id=$2
           and p.status in ('pending','unknown') and p.withdrawn_at is null`,
        [projectId, actorId],
    );
    await client.query(
        "update invitations set revoked_at=clock_timestamp() where project_id=$1 and issuer_id=$2 and used_by is null and revoked_at is null",
        [projectId, actorId],
    );
}

export async function membership(
    client: PoolClient,
    actorId: string,
    workspaceId: string,
    change: Change,
) {
    const { command, operationId } = change;
    await lockMembershipChange(client);
    // Fence login, concurrent owner-issued invitations, redemption and new
    // assignments before touching membership, grants, or invitations.
    if (command !== "identity.addOwner")
        await client.query(
            "select from accounts where id=$1 for no key update",
            [actorId],
        );
    const space = await workspaceAccess(client, workspaceId, actorId, true);
    if (space.personal) forbidden();
    return applyOnce(
        client,
        { actorId, workspaceId, command, operationId },
        change,
        async (id) => {
            if (command === "identity.transferProject")
                await projectAccess(client, id, actorId, true);
        },
        async () => {
            if (change.command === "identity.leaveTeam") {
                await leave(client, workspaceId, actorId);
                return { id: workspaceId, revision: 1 };
            }
            if (space.role !== "owner") forbidden();
            const { toId } = change;
            if (actorId === toId) invalid("请选择其他成员");
            const target = await workspaceAccess(
                client,
                workspaceId,
                toId,
                true,
            );
            if (change.command === "identity.addOwner") {
                if (target.role === "owner") invalid("该成员已经是团队所有者");
                await client.query(
                    "update members set role='owner' where workspace_id=$1 and user_id=$2",
                    [workspaceId, toId],
                );
                return { id: workspaceId, revision: 1, details: { toId } };
            }
            if (target.role !== "owner") invalid("请先将接手人设为团队所有者");
            await moveProject(
                client,
                workspaceId,
                actorId,
                change.projectId,
                toId,
            );
            return { id: change.projectId, revision: 1, details: { toId } };
        },
    );
}

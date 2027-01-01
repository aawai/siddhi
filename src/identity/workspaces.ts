import { randomBytes } from "node:crypto";
import { revokeAssignments } from "../execution/revocation.ts";
import type { PoolClient } from "pg";
import type { Workspace } from "../../shared/identity.ts";
import {
    lockMembershipChange,
    requireTransferred,
} from "../handoffs/departure.ts";
import { audit, forbidden, invalid, notFound, sha256 } from "../write.ts";
import { projectAccess, workspaceAccess, type Principal } from "./access.ts";

type Project = Workspace["projects"][number];

// Both reads project the same audience, including when recovery has removed
// the owner's explicit grant or left an inactive membership behind.
const visibleSpaces = `with visible_spaces as (
    select w.id, w.name, w.created_at, w.personal_owner is not null as personal, m.role
    from workspaces w
    join members m on m.workspace_id=w.id and m.active
    join accounts a on a.id=m.user_id and a.disabled_at is null
    where m.user_id=$1 and (w.personal_owner is null or w.personal_owner=$1)
      and exists (select from installation where not safe_mode)
)`;
const activeMembers = `from members m join accounts a on a.id=m.user_id
    where m.workspace_id=w.id and m.active and a.disabled_at is null
      and (not w.personal or m.user_id=$1)`;
const visibleProjects = `select p.id, p.name, p.private, p.owner_id as "ownerId",
    array(select m.user_id ${activeMembers}
          and (not p.private or exists (
              select from project_members g where g.project_id=p.id and g.user_id=m.user_id
          )) order by m.user_id) as "memberIds"
    from projects p where p.workspace_id=w.id and p.archived_at is null
      and (not p.private or exists (
          select from project_members g where g.project_id=p.id and g.user_id=$1
      ))`;

export async function listWorkspaces(
    client: PoolClient,
    actor: Principal,
): Promise<Workspace[]> {
    const result = await client.query<Workspace>(
        `${visibleSpaces}
         select w.id, w.name, w.personal, w.role,
                (select json_agg(json_build_object('id',a.id,'handle',a.handle,'role',m.role)
                                 order by a.id) ${activeMembers}) as members,
                (select coalesce(json_agg(v order by v.id),'[]')
                 from (${visibleProjects}) v) as projects
         from visible_spaces w order by w.personal desc, w.created_at, w.id`,
        [actor.id],
    );
    return result.rows;
}

export async function getProject(
    client: PoolClient,
    actor: Principal,
    projectId: string,
): Promise<Project> {
    const result = await client.query<Project>(
        `${visibleSpaces}
         select v.* from visible_spaces w
         cross join lateral (${visibleProjects} and p.id=$2) v`,
        [actor.id, projectId],
    );
    return result.rows[0] ?? notFound();
}

async function requireOwner(
    client: PoolClient,
    actor: Principal,
    workspaceId: string,
) {
    const space = await workspaceAccess(client, workspaceId, actor.id, true);
    if (space.role !== "owner") forbidden();
    return space;
}

export async function createTeam(
    client: PoolClient,
    actor: Principal,
    name: string,
): Promise<{ id: string }> {
    const result = await client.query<{ id: string }>(
        `with team as (insert into workspaces(name) values ($1) returning id)
         insert into members(workspace_id,user_id,role)
         select id,$2,'owner' from team returning workspace_id as id`,
        [name, actor.id],
    );
    const team = result.rows[0]!;
    await audit(client, {
        actorId: actor.id,
        workspaceId: team.id,
        command: "identity.createTeam",
        resourceId: team.id,
    });
    return team;
}

export async function createProject(
    client: PoolClient,
    actor: Principal,
    workspaceId: string,
    input: { name: string; private: boolean },
): Promise<{ id: string }> {
    await requireOwner(client, actor, workspaceId);
    const result = await client.query<{ id: string }>(
        `with created as (
             insert into projects(workspace_id,name,private,owner_id)
             values ($1,$2,$3,$4) returning workspace_id,id,owner_id
         ) insert into project_members(workspace_id,project_id,user_id)
           select workspace_id,id,owner_id from created returning project_id as id`,
        [workspaceId, input.name, input.private, actor.id],
    );
    const project = result.rows[0]!;
    await audit(client, {
        actorId: actor.id,
        workspaceId,
        command: "identity.createProject",
        resourceId: project.id,
    });
    return project;
}

export async function issueInvite(
    client: PoolClient,
    actor: Principal,
    workspaceId: string,
    projectId: string | null,
): Promise<{ token: string; expiresAt: string }> {
    const space = await requireOwner(client, actor, workspaceId);
    if (space.personal) forbidden();
    if (projectId !== null) {
        const project = await projectAccess(client, projectId, actor.id, true);
        if (project.workspaceId !== workspaceId) notFound();
        if (project.ownerId !== actor.id) forbidden();
    }
    const token = randomBytes(32).toString("base64url");
    const result = await client.query<{ id: string; expiresAt: Date }>(
        `insert into invitations(workspace_id,project_id,issuer_id,token_hash,generation,expires_at)
         select $1,$2,$3,$4,generation,clock_timestamp()+interval '24 hours'
         from installation where not safe_mode
         returning id,expires_at as "expiresAt"`,
        [workspaceId, projectId, actor.id, sha256(token)],
    );
    const invite = result.rows[0] ?? forbidden();
    await audit(client, {
        actorId: actor.id,
        workspaceId,
        command: "identity.issueInvite",
        resourceId: invite.id,
        details: { projectId },
    });
    return { token, expiresAt: invite.expiresAt.toISOString() };
}

export async function setGrant(
    client: PoolClient,
    actor: Principal,
    projectId: string,
    userId: string,
    grant: boolean,
): Promise<void> {
    const project = await projectAccess(client, projectId, actor.id, true);
    const { workspaceId } = project;
    const space = await requireOwner(client, actor, workspaceId);
    if (space.personal || project.ownerId !== actor.id) forbidden();
    if (!project.private) invalid("公开项目无需单独授权");
    if (!grant && userId === project.ownerId)
        invalid("不能撤销项目所有者的权限");
    await workspaceAccess(client, workspaceId, userId, true);
    const result = await client.query(
        grant
            ? `insert into project_members(workspace_id,project_id,user_id)
               values ($1,$2,$3) on conflict do nothing`
            : `delete from project_members where workspace_id=$1 and project_id=$2 and user_id=$3`,
        [workspaceId, projectId, userId],
    );
    if (result.rowCount) {
        if (!grant)
            await revokeAssignments(client, userId, workspaceId, projectId);
        await audit(client, {
            actorId: actor.id,
            workspaceId,
            command: grant ? "identity.grantProject" : "identity.revokeProject",
            resourceId: projectId,
            details: { userId },
        });
    }
}

export async function disableAccount(
    client: PoolClient,
    actor: Principal,
    workspaceId: string,
    userId: string,
): Promise<void> {
    await lockMembershipChange(client);
    const space = await requireOwner(client, actor, workspaceId);
    if (!actor.localOwner || space.personal || userId === actor.id) forbidden();
    // Lock the account before its sessions and invitations, in the same order
    // as login and redemption. Concurrent issuers must finish before cleanup.
    const result = await client.query(
        `update accounts set disabled_at=clock_timestamp()
         where id=$1 and disabled_at is null and not local_owner and exists (
             select from members where workspace_id=$2 and user_id=$1 and active for share
         )`,
        [userId, workspaceId],
    );
    if (!result.rowCount) notFound();
    await requireTransferred(client, userId, null);
    await revokeAssignments(client, userId, null, null);
    await client.query("delete from sessions where user_id=$1", [userId]);
    await client.query(
        `update invitations set revoked_at=clock_timestamp()
         where issuer_id=$1 and used_by is null and revoked_at is null`,
        [userId],
    );
    await audit(client, {
        actorId: actor.id,
        workspaceId,
        command: "identity.disableAccount",
        resourceId: userId,
    });
}

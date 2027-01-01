import type { PoolClient } from "pg";
import { z } from "zod";

import {
    projectList,
    type followItem,
    type PlanChange,
    type createMilestone,
    type archiveProject,
} from "../../shared/planning.ts";
import { resourceAccess, workspaceAccess } from "../identity/access.ts";
import {
    applyOnce,
    forbidden,
    invalid,
    notFound,
    Rejection,
} from "../write.ts";

type Follow = z.infer<typeof followItem>;
async function lockedItem(client: PoolClient, id: string, actorId: string) {
    const { rows } = await client.query<{
        workspaceId: string;
        projectId: string | null;
        authorId: string;
        private: boolean;
        archived: boolean;
        revision: number;
    }>(
        `select workspace_id as "workspaceId",project_id as "projectId",owner_id as "authorId",private,archived_at is not null as archived,revision from items where id=$1 for update`,
        [id],
    );
    const item = rows[0] ?? notFound();
    await resourceAccess(client, item, actorId, true);
    if (item.archived && item.authorId !== actorId) notFound();
    return item;
}
export async function changeItem(
    client: PoolClient,
    id: string,
    actorId: string,
    input: PlanChange | Follow,
) {
    const item = await lockedItem(client, id, actorId);
    const { workspaceId, revision, authorId } = item;
    if ("change" in input && authorId !== actorId) forbidden();
    if ("following" in input && item.archived) notFound();
    const action = {
        workspaceId,
        actorId,
        operationId: input.operationId,
        command: "change" in input ? "item.plan" : "personal.follow",
    };
    return applyOnce(
        client,
        action,
        { id, ...input },
        async (prior) => {
            if (prior !== id) {
                const previous = await lockedItem(client, prior, actorId);
                if (
                    ("change" in input && previous.authorId !== actorId) ||
                    ("following" in input && previous.archived)
                )
                    notFound();
            }
        },
        async () => {
            if ("following" in input) {
                await client.query(
                    input.following
                        ? "insert into item_follows(workspace_id,item_id,user_id) values($1,$2,$3) on conflict do nothing"
                        : "delete from item_follows where workspace_id=$1 and item_id=$2 and user_id=$3",
                    [workspaceId, id, actorId],
                );
                return { id, revision };
            }
            if (input.revision !== revision)
                throw new Rejection(
                    409,
                    "ITEM_STALE",
                    "事项已有更新，请核对最新内容",
                    { revision },
                );
            const { change } = input;
            if ("archived" in change) {
                if (item.archived === change.archived)
                    invalid("归档状态未改变");
                await client.query(
                    "update items set archived_at=case when $2 then clock_timestamp() end,revision=revision+1,updated_at=clock_timestamp() where id=$1",
                    [id, change.archived],
                );
                return {
                    id,
                    revision: revision + 1,
                    details: { archived: change.archived },
                };
            }
            if (item.archived) invalid("请先找回已归档事项");
            if (change.milestoneId) {
                const milestone = await client.query(
                    "select from milestones where id=$1 and workspace_id=$2 and project_id is not distinct from $3 for share",
                    [change.milestoneId, workspaceId, item.projectId],
                );
                if (!milestone.rowCount) notFound();
            }
            await client.query(
                `update items set revision=revision+1,updated_at=clock_timestamp(),priority=coalesce($2,priority),tags=coalesce($3,tags),planned_release=coalesce($4,planned_release),
 due_at=case when $5 then $6::date else due_at end,milestone_id=case when $7 then $8::uuid else milestone_id end where id=$1`,
                [
                    id,
                    change.priority,
                    change.tags,
                    change.plannedRelease,
                    "dueAt" in change,
                    change.dueAt,
                    "milestoneId" in change,
                    change.milestoneId,
                ],
            );
            return {
                id,
                revision: revision + 1,
                details: { fields: Object.keys(change) },
            };
        },
    );
}

export async function addMilestone(
    client: PoolClient,
    workspaceId: string,
    actorId: string,
    input: z.infer<typeof createMilestone>,
) {
    const authorize = async (projectId: string | null) => {
        await resourceAccess(
            client,
            { workspaceId, projectId, private: false, authorId: actorId },
            actorId,
            true,
        );
    };
    await authorize(input.projectId);
    return applyOnce(
        client,
        {
            workspaceId,
            actorId,
            command: "milestone.create",
            operationId: input.operationId,
        },
        input,
        async (prior) => {
            const { rows } = await client.query<{ project_id: string | null }>(
                "select project_id from milestones where id=$1 and workspace_id=$2 for share",
                [prior, workspaceId],
            );
            await authorize((rows[0] ?? notFound()).project_id);
        },
        async () => {
            const { rows } = await client.query<{ id: string }>(
                "insert into milestones(workspace_id,project_id,name,due_at,author_id) values($1,$2,$3,$4,$5) returning id",
                [
                    workspaceId,
                    input.projectId,
                    input.name,
                    input.dueAt,
                    actorId,
                ],
            );
            return { id: rows[0].id, revision: 1 };
        },
    );
}

// Project rows have no revision column. Count committed archive transitions
// after acquiring the project lock, including restore → archive cycles.
const projectRevision = `(select count(*)::int+1 from audit a where a.resource_id=p.id and a.workspace_id=p.workspace_id and a.command='project.archive')`;
export async function projects(
    client: PoolClient,
    workspaceId: string,
    actorId: string,
) {
    if ((await workspaceAccess(client, workspaceId, actorId)).role !== "owner")
        forbidden();
    const { rows } = await client.query(
        `select p.id,p.name,p.archived_at is not null as archived,${projectRevision} as revision from projects p where workspace_id=$1 and owner_id=$2 and (not private or exists(select from project_members g where g.project_id=p.id and g.user_id=$2)) order by p.name,p.id`,
        [workspaceId, actorId],
    );
    return projectList.parse(rows);
}
async function lockedProject(client: PoolClient, id: string, actorId: string) {
    const { rows } = await client.query<{
        workspace_id: string;
        owner_id: string;
        private: boolean;
        archived: boolean;
    }>(
        "select workspace_id,owner_id,private,archived_at is not null as archived from projects where id=$1 for update",
        [id],
    );
    const project = rows[0] ?? notFound();
    const space = await workspaceAccess(
        client,
        project.workspace_id,
        actorId,
        true,
    );
    if (
        project.private &&
        !(
            await client.query(
                "select from project_members where project_id=$1 and user_id=$2 for share",
                [id, actorId],
            )
        ).rowCount
    )
        notFound();
    if (space.role !== "owner" || actorId !== project.owner_id) forbidden();
    return project;
}
export async function setArchive(
    client: PoolClient,
    id: string,
    actorId: string,
    input: z.infer<typeof archiveProject>,
) {
    const project = await lockedProject(client, id, actorId);
    return applyOnce(
        client,
        {
            actorId,
            workspaceId: project.workspace_id,
            command: "project.archive",
            operationId: input.operationId,
        },
        { id, ...input },
        async (prior) => {
            if (prior !== id) await lockedProject(client, prior, actorId);
        },
        async () => {
            const { rows } = await client.query<{ revision: number }>(
                `select ${projectRevision} as revision from projects p where p.id=$1`,
                [id],
            );
            if (rows[0].revision !== input.revision)
                throw new Rejection(
                    409,
                    "PROJECT_STALE",
                    "项目状态已变，请刷新后重试",
                );
            if (input.archived === project.archived) invalid("归档状态未改变");
            await client.query(
                "update projects set archived_at=case when $2 then clock_timestamp() end where id=$1",
                [id, input.archived],
            );
            return {
                id,
                revision: input.revision + 1,
                details: { archived: input.archived },
            };
        },
    );
}

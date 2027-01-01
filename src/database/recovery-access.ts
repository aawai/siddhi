import { revokeDeliveries } from "../execution/revocation.ts";
import { freezeExecution } from "../metering/restore.ts";
import { executionReview } from "../metering/recovery.ts";
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { PoolClient } from "pg";
import { z } from "zod";
import { sha256, transaction } from "../write.ts";
import { failure, writePrivate } from "./storage.ts";
import type { DatabaseTarget } from "./target.ts";

const approvals = z.strictObject({
    generation: z.int().min(2),
    backupId: z.uuid().toLowerCase(),
    userIds: z.array(z.uuid()),
    memberships: z.array(
        z.strictObject({
            workspaceId: z.uuid(),
            userId: z.uuid(),
            role: z.enum(["owner", "member"]),
        }),
    ),
    projects: z.array(
        z.strictObject({ projectId: z.uuid(), userId: z.uuid() }),
    ),
});

export async function freezeAccess(
    db: DatabaseTarget,
    point: { id: string; createdAt: string },
    generation: number,
): Promise<void> {
    await transaction(db.pool, async (client) => {
        // The generation fence keeps historical outbox rows inert without
        // claiming that any of the outstanding deliveries actually happened.
        const result = await client.query(
            `update installation set generation=$3, safe_mode=true
             where id=$1 and generation=$2 and generation<$3
               and not exists (select from outbox where generation >= $3)`,
            [db.id, db.generation, generation],
        );
        if (!result.rowCount) throw failure("INVALID_RECOVERY_GENERATION");
        await client.query("delete from sessions");
        await freezeExecution(client);
        await client.query(
            "update invitations set revoked_at=now() where used_by is null and revoked_at is null",
        );
        // Host recovery actions are local audit entries, not outbound events.
        await client.query(
            `with frozen as (
                insert into recoveries(installation_id,generation,backup_id,backup_at)
                values ($1,$2,$3,$4) returning id,generation,backup_id
             ) insert into audit(command,resource_id,details)
               select 'recovery.freeze',id,jsonb_build_object('generation',generation,'backupId',backup_id)
               from frozen`,
            [db.id, generation, point.id, point.createdAt],
        );
    });
}

async function pending(client: PoolClient, db: DatabaseTarget, lock: boolean) {
    const { rows } = await client.query<{
        id: string;
        backupId: string;
        backupAt: Date;
        switchAt: Date;
    }>(
        `select r.id, r.backup_id as "backupId", r.backup_at as "backupAt", r.switch_at as "switchAt"
         from installation i join recoveries r on r.installation_id=i.id and r.generation=i.generation
         where i.id=$1 and i.generation=$2 and i.safe_mode and r.completed_at is null and r.switch_at is not null
         ${lock ? "for update" : ""}`,
        [db.id, db.generation],
    );
    if (!rows[0]) throw failure("NOT_IN_RECOVERY");
    return rows[0];
}

export async function issueRecoveryToken(db: DatabaseTarget): Promise<void> {
    await transaction(db.pool, async (client) => {
        const { id } = await pending(client, db, true);
        const token = randomBytes(32).toString("hex");
        await client.query(
            `update recoveries set token_hash=$2, token_expires=clock_timestamp()+interval '15 minutes'
             where id=$1`,
            [id, sha256(token)],
        );
        await writePrivate(join(db.root, "recovery-token"), token);
    });
}

export async function reviewAccess(db: DatabaseTarget) {
    return transaction(
        db.pool,
        async (client) => {
            const { backupId, backupAt, switchAt } = await pending(
                client,
                db,
                false,
            );
            const users = await client.query<{
                userId: string;
                handle: string;
                localOwner: boolean;
                disabled: boolean;
            }>(`select id as "userId", handle, local_owner as "localOwner", disabled_at is not null as disabled
                from accounts order by id`);
            const memberships = await client.query<{
                workspaceId: string;
                userId: string;
                role: "owner" | "member";
                active: boolean;
                personalOwner: string | null;
            }>(`select workspace_id as "workspaceId", user_id as "userId", role, active, personal_owner as "personalOwner"
                from members join workspaces on workspace_id=id order by workspace_id,user_id`);
            const projects = await client.query<{
                workspaceId: string;
                projectId: string;
                userId: string;
            }>(`select workspace_id as "workspaceId", project_id as "projectId", user_id as "userId"
                from project_members order by project_id,user_id`);
            return {
                generation: db.generation,
                backupId,
                backupAt: backupAt.toISOString(),
                switchAt: switchAt.toISOString(),
                users: users.rows,
                memberships: memberships.rows,
                projects: projects.rows,
                execution: await executionReview(client, db.generation),
            };
        },
        true,
    );
}

export async function resumeAccess(
    db: DatabaseTarget,
    token: string,
    selection: z.infer<typeof approvals>,
): Promise<void> {
    await transaction(db.pool, async (client) => {
        const { id, backupId } = await pending(client, db, true);
        const proof = await client.query(
            `update recoveries set token_hash=null, token_expires=null
             where id=$1 and token_hash=$2 and token_expires>clock_timestamp()`,
            [id, sha256(token)],
        );
        if (!proof.rowCount) throw failure("INVALID_RECOVERY_TOKEN");
        const parsed = approvals.safeParse(selection);
        if (
            !parsed.success ||
            parsed.data.generation !== db.generation ||
            parsed.data.backupId !== backupId
        )
            throw failure("INVALID_RECOVERY_SELECTION");
        const { userIds, memberships, projects } = parsed.data;

        // Only subtract access. Check the exact remaining sets before commit:
        // even one duplicate, missing, inactive or orphan approval must roll back.
        const accounts = await client.query<{ userId: string }>(
            `update accounts set disabled_at=now() where disabled_at is null and not (id=any($1::uuid[])) returning id as "userId"`,
            [userIds],
        );
        const removed = await client.query<{
            userId: string;
            workspaceId: string;
        }>(
            `update members m set active=false where active and not exists (
                select from jsonb_to_recordset($1) as approved("workspaceId" uuid,"userId" uuid,role text)
                where "workspaceId"=workspace_id and "userId"=user_id and approved.role=m.role
             ) returning user_id as "userId",workspace_id as "workspaceId"`,
            [JSON.stringify(memberships)],
        );
        // Unlike memberships, explicit project grants have no inactive flag.
        // Retain the revoked edges in local audit, not in the live grant table.
        const grants = await client.query<{
            userId: string;
            workspaceId: string;
            projectId: string;
        }>(
            `with revoked as (
                delete from project_members where not exists (
                    select from jsonb_to_recordset($1) as approved("projectId" uuid,"userId" uuid)
                    where "projectId"=project_id and "userId"=user_id
                ) returning workspace_id, project_id, user_id
             ) insert into audit(command,resource_id,workspace_id,details)
               select 'recovery.revokeProject',$2,workspace_id,jsonb_build_object('projectId',project_id,'userId',user_id)
               from revoked returning details->>'userId' as "userId",workspace_id as "workspaceId",details->>'projectId' as "projectId"`,
            [JSON.stringify(projects), id],
        );
        const verified = await client.query(
            `select where not exists (select from accounts where local_owner and disabled_at is not null)
               and not exists (select from workspaces w join accounts a on a.id=w.personal_owner where a.disabled_at is null and not exists (select from members m where m.workspace_id=w.id and m.user_id=a.id and m.active and m.role='owner'))
               and (select count(*) from accounts where disabled_at is null)=$1
               and (select count(*) from members m join accounts a on a.id=m.user_id
                    join workspaces w on w.id=m.workspace_id
                    where m.active and a.disabled_at is null
                      and (w.personal_owner is null or w.personal_owner=m.user_id))=$2
               and (select count(*) from project_members join members using(workspace_id,user_id)
                    where active)=$3`,
            [userIds.length, memberships.length, projects.length],
        );
        if (!verified.rowCount) throw failure("INVALID_RECOVERY_SELECTION");
        // Safe mode may be reviewing a pre-delivery schema before migration.
        if (
            (accounts.rowCount || removed.rowCount || grants.rowCount) &&
            (
                await client.query(
                    "select where to_regclass('public.delivery_revocations') is not null",
                )
            ).rowCount
        )
            await revokeDeliveries(client, [
                ...accounts.rows,
                ...removed.rows,
                ...grants.rows,
            ]);
        await client.query(
            "update recoveries set reviewed_users=$2, completed_at=clock_timestamp() where id=$1",
            [id, userIds],
        );
        await client.query(
            "insert into audit(command,resource_id,details) values ('recovery.resume',$1,$2)",
            [id, { ...parsed.data, hostUid: process.getuid?.() }],
        );
        if (
            (
                await client.query(
                    "select from information_schema.columns where table_schema='public' and table_name='execution_recovery' and column_name='authority'",
                )
            ).rowCount
        )
            await client.query(
                "update execution_recovery set authority=null where epoch=$1",
                [db.generation],
            );
        await client.query(
            "update installation set safe_mode=false where id=$1",
            [db.id],
        );
        await rm(join(db.root, "recovery-token"), { force: true });
    });
}

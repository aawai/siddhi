import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
    freezeAccess,
    issueRecoveryToken,
    resumeAccess,
    reviewAccess,
} from "../../src/database/recovery-access.ts";
import { readPrivate } from "../../src/database/storage.ts";
import { database } from "../support/database.ts";

const point = { id: randomUUID(), createdAt: "2026-01-01T00:00:00.000Z" };
const empty = {
    generation: 2,
    backupId: point.id,
    userIds: [],
    memberships: [],
    projects: [],
};

test("recovery proof expires, rotates and is single-use even on an empty installation", async (t) => {
    const db = await database(t);
    const path = join(db.root, "recovery-token");
    await assert.rejects(issueRecoveryToken(db), { code: "NOT_IN_RECOVERY" });
    await assert.rejects(freezeAccess(db, point, db.generation), {
        code: "INVALID_RECOVERY_GENERATION",
    });
    const restored = { ...db, generation: db.generation + 1 };
    await freezeAccess(db, point, restored.generation);
    await assert.rejects(reviewAccess(db), { code: "NOT_IN_RECOVERY" });
    await assert.rejects(issueRecoveryToken(restored), {
        code: "NOT_IN_RECOVERY",
    });
    await db.pool.query("update recoveries set switch_at=clock_timestamp()");
    await issueRecoveryToken(restored);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const first = await readPrivate(path);
    const invalid = { code: "INVALID_RECOVERY_TOKEN" };
    await assert.rejects(resumeAccess(restored, "incorrect", empty), invalid);
    await issueRecoveryToken(restored);
    await assert.rejects(resumeAccess(restored, first, empty), invalid);
    const expired = await readPrivate(path);
    await db.pool.query(
        "update recoveries set token_expires=now()-interval '1 second'",
    );
    await assert.rejects(resumeAccess(restored, expired, empty), invalid);
    await issueRecoveryToken(restored);
    const token = await readPrivate(path);
    await resumeAccess(restored, token, empty);
    await assert.rejects(stat(path), { code: "ENOENT" });
    await assert.rejects(resumeAccess(restored, token, empty), {
        code: "NOT_IN_RECOVERY",
    });
    await assert.rejects(issueRecoveryToken(restored), {
        code: "NOT_IN_RECOVERY",
    });
    const completed = await db.pool
        .query(`select from recoveries where completed_at is not null
        and token_hash is null and token_expires is null and reviewed_users='{}'`);
    assert.equal(completed.rowCount, 1);
});

test("resume preserves history and only approved active accounts, roles and explicit grants", async (t) => {
    const db = await database(t);
    const { pool } = db;
    const owner = randomUUID(),
        guest = randomUUID(),
        other = randomUUID(),
        disabled = randomUUID();
    const team = randomUUID(),
        personal = randomUUID(),
        inactive = randomUUID();
    const project = randomUUID();
    await pool.query(
        `insert into accounts(id,handle,password_hash,local_owner,disabled_at) values
         ($1,'host','private-hash',true,null), ($2,'guest','private-hash',false,null),
         ($3,'other','private-hash',false,null), ($4,'disabled','private-hash',false,now())`,
        [owner, guest, other, disabled],
    );
    await pool.query(
        `insert into workspaces(id,name,personal_owner) values
         ($1,'private-team',null), ($2,'private-space',$3), ($4,'private-inactive',null)`,
        [team, personal, owner, inactive],
    );
    await pool.query(
        `insert into members(workspace_id,user_id,role,active) values
         ($1,$2,'owner',true), ($1,$3,'member',true), ($1,$4,'member',true),
         ($5,$2,'owner',true), ($5,$3,'member',true), ($6,$3,'owner',false)`,
        [team, owner, guest, other, personal, inactive],
    );
    await pool.query(
        `insert into projects(id,workspace_id,name,private,owner_id) values ($1,$2,'private-project',true,$3)`,
        [project, team, owner],
    );
    await pool.query(
        `insert into project_members(workspace_id,project_id,user_id) values ($1,$2,$3), ($1,$2,$4), ($1,$2,$5)`,
        [team, project, owner, guest, other],
    );
    await pool.query(
        `insert into sessions(token_hash,user_id,generation,expires_at) values ('private-session',$1,$2,now()+interval '1 day')`,
        [guest, db.generation],
    );
    await pool.query(
        `insert into invitations(workspace_id,issuer_id,token_hash,generation,expires_at,used_by) values
         ($1,$2,'private-invite',$3,now()+interval '1 hour',null),
         ($1,$2,'private-used',$3,now()+interval '1 hour',$4)`,
        [team, owner, db.generation, guest],
    );
    await pool.query(
        `with event as (insert into audit(command,actor_id) values ('historical',$1) returning id)
         insert into outbox(audit_id,generation) select id,$2 from event`,
        [guest, db.generation],
    );
    const restored = { ...db, generation: db.generation + 3 };
    await freezeAccess(db, point, restored.generation);
    await db.pool.query("update recoveries set switch_at=clock_timestamp()");
    assert.equal((await pool.query("select from sessions")).rowCount, 0);
    assert.equal(
        (
            await pool.query(
                "select from invitations where used_by is null and revoked_at is not null",
            )
        ).rowCount,
        1,
    );
    assert.equal(
        (
            await pool.query(
                "select from invitations where used_by is not null and revoked_at is null",
            )
        ).rowCount,
        1,
    );
    await issueRecoveryToken(restored);
    const token = await readPrivate(join(db.root, "recovery-token"));
    const review = await reviewAccess(restored);
    assert.equal(review.backupId, point.id);
    assert.equal(review.backupAt, point.createdAt);
    assert.equal(
        review.users.find((u) => u.userId === owner)?.localOwner,
        true,
    );
    assert.equal(
        review.users.find((u) => u.userId === disabled)?.disabled,
        true,
    );
    assert.equal(
        review.memberships.find((m) => m.workspaceId === inactive)?.active,
        false,
    );
    assert.ok(
        review.projects.some(
            (p) => p.userId === guest && p.projectId === project,
        ),
    );
    assert.ok(!JSON.stringify(review).includes("private-"));
    const approved = {
        generation: review.generation,
        backupId: review.backupId,
        userIds: [owner, guest],
        memberships: [
            { workspaceId: team, userId: owner, role: "owner" as const },
            { workspaceId: team, userId: guest, role: "member" as const },
            { workspaceId: personal, userId: owner, role: "owner" as const },
        ],
        projects: [{ projectId: project, userId: owner }],
    };
    for (const selection of [
        empty,
        { ...approved, generation: review.generation - 1 },
        { ...approved, backupId: randomUUID() },
        { ...approved, memberships: approved.memberships.slice(0, 2) },
        {
            ...approved,
            memberships: approved.memberships.map((m) => ({
                ...m,
                role: "member" as const,
            })),
        },
        { ...approved, userIds: [owner, guest, disabled] },
        { ...approved, userIds: [owner, guest, guest] },
        { ...approved, userIds: [owner] },
        {
            ...approved,
            memberships: [
                ...approved.memberships,
                {
                    workspaceId: personal,
                    userId: guest,
                    role: "member" as const,
                },
            ],
        },
        {
            ...approved,
            memberships: [
                ...approved.memberships,
                {
                    workspaceId: inactive,
                    userId: guest,
                    role: "owner" as const,
                },
            ],
        },
        { ...approved, memberships: [] },
        { ...approved, projects: [{ projectId: randomUUID(), userId: owner }] },
    ]) {
        await assert.rejects(resumeAccess(restored, token, selection), {
            code: "INVALID_RECOVERY_SELECTION",
        });
    }
    assert.deepEqual(await reviewAccess(restored), review);
    await resumeAccess(restored, token, approved);
    const { rows } = await pool.query(
        `select safe_mode,reviewed_users from installation join recoveries using(generation)`,
    );
    assert.deepEqual(rows, [
        { safe_mode: false, reviewed_users: approved.userIds },
    ]);
    assert.deepEqual(
        (
            await pool.query(
                "select handle from accounts where disabled_at is null order by handle",
            )
        ).rows,
        [{ handle: "guest" }, { handle: "host" }],
    );
    assert.deepEqual(
        (
            await pool.query(
                `select workspace_id as "workspaceId", user_id as "userId",role from members where active order by (workspace_id=$1),role desc`,
                [personal],
            )
        ).rows,
        approved.memberships,
    );
    assert.deepEqual(
        (
            await pool.query(
                `select project_id as "projectId", user_id as "userId" from project_members`,
            )
        ).rows,
        approved.projects,
    );
    assert.equal((await pool.query("select from sessions")).rowCount, 0);
    assert.equal(
        (
            await pool.query(
                "select from invitations where used_by is null and revoked_at is null",
            )
        ).rowCount,
        0,
    );
    const queue = await pool.query(
        `select o.generation, o.dispatched_at, a.command from outbox o join audit a on a.id=o.audit_id`,
    );
    assert.deepEqual(queue.rows, [
        {
            generation: db.generation,
            dispatched_at: null,
            command: "historical",
        },
    ]);
    const dispatchable = await pool.query(
        `select from outbox join installation using(generation) where not safe_mode and dispatched_at is null`,
    );
    assert.equal(dispatchable.rowCount, 0);
    const audit = await pool.query(
        "select command,details from audit where command like 'recovery.%'",
    );
    assert.ok(audit.rows.some((row) => row.command === "recovery.freeze"));
    assert.ok(audit.rows.some((row) => row.command === "recovery.resume"));
    assert.ok(!JSON.stringify(audit.rows).includes(token));
});

test("S13 旧版安装在安全模式中尚未迁移也可复核和恢复人工访问", async (t) => {
    const db = await database(t);
    const restored = { ...db, generation: 2 };
    await freezeAccess(db, point, 2);
    await db.pool.query(
        "update recoveries set switch_at=clock_timestamp(); alter table execution_recovery rename to unavailable_until_upgrade",
    );
    const old = await reviewAccess(restored);
    assert.equal(old.execution, null);
    assert.equal(old.backupId, point.id);
    await issueRecoveryToken(restored);
    await resumeAccess(
        restored,
        await readPrivate(join(db.root, "recovery-token")),
        empty,
    );
    assert.equal(
        (await db.pool.query("select safe_mode from installation")).rows[0]
            .safe_mode,
        false,
    );
});

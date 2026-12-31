import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { createBackup } from "../../src/database/backup.ts";
import { openDatabase } from "../../src/database/instance.ts";
import { readPrivate } from "../../src/database/storage.ts";
import {
    issueRecoveryToken,
    resumeAccess,
    reviewAccess,
} from "../../src/database/recovery-access.ts";
import { rootForRecovery } from "../support/database.ts";
import { session } from "../../shared/identity.ts";
import {
    account,
    threePeople,
    startApi,
    rejected,
} from "../support/identity.ts";

test("S13: restoring an earlier shared installation revokes sessions, invitations and unapproved membership after a second restart", async (t) => {
    const root = await rootForRecovery(t);
    let db = await openDatabase(root);
    try {
        const { api, a, owner, workspaceId, projectId, executorId } =
            await threePeople(t, db);
        const expected = {
            "X-Expected-User-Id": owner.user!.id,
            "X-Expected-Epoch": owner.epoch!,
        };
        const unused = await a.invite(workspaceId, projectId);
        const old = await api.client().post("/login", account("甲"));
        const cookie = old.headers.get("set-cookie")!.split(";")[0];
        const point = await createBackup(db, "manual");
        await a.write("/workspaces/" + workspaceId + "/disable", {
            userId: executorId,
        });
        await api.stop();
        await db.restore(point.id, true);
        db = await openDatabase(root);
        const isolated = await startApi(db);
        try {
            await rejected(
                await isolated
                    .client()
                    .send("/session", { headers: { cookie } }),
                503,
                "NOT_READY",
            );
        } finally {
            await isolated.stop();
        }
        await db.stop();
        db = await openDatabase(root);
        assert.equal(await db.ready(), false);
        const review = await reviewAccess(db);
        assert.ok(
            review.users.some((u) => u.userId === executorId && !u.disabled),
        );
        await issueRecoveryToken(db);
        await resumeAccess(
            db,
            await readPrivate(join(root, "recovery-token")),
            {
                generation: review.generation,
                backupId: review.backupId,
                userIds: review.users
                    .filter((u) => u.userId !== executorId)
                    .map((u) => u.userId),
                memberships: review.memberships
                    .filter((m) => m.userId !== executorId)
                    .map(({ workspaceId, userId, role }) => ({
                        workspaceId,
                        userId,
                        role,
                    })),
                projects: review.projects
                    .filter((p) => p.userId !== executorId)
                    .map(({ projectId, userId }) => ({ projectId, userId })),
            },
        );
        await db.stop();
        db = await openDatabase(root);
        const live = await startApi(db);
        try {
            const client = live.client();
            assert.equal(
                session.parse(
                    await (
                        await client.send("/session", { headers: { cookie } })
                    ).json(),
                ).user,
                null,
            );
            await rejected(
                await client.send("/projects/" + projectId, {
                    headers: { ...expected, cookie },
                }),
                401,
                "SIGN_IN_REQUIRED",
            );
            await rejected(
                await client.post("/login", account("乙")),
                401,
                "INVALID_CREDENTIALS",
            );
            await rejected(
                await client.post("/redeem", {
                    ...account("丁"),
                    token: unused.token,
                }),
                422,
                "INVALID_INVITATION",
            );
            await client.write("/login", account("甲"));
            const restored = await client.who();
            assert.equal(restored.user?.id, owner.user!.id);
            assert.notEqual(restored.epoch, owner.epoch);
            for (const path of ["/session", "/projects/" + projectId]) {
                const error = await rejected(
                    await client.send(path, { headers: expected }),
                    401,
                    "EPOCH_CHANGED",
                );
                assert.deepEqual(error.details, {});
                assert.ok(!error.message.includes(restored.epoch!));
            }
            await rejected(
                await client.post("/teams", { name: "恢复前的请求" }, expected),
                401,
                "EPOCH_CHANGED",
            );
            assert.deepEqual(await client.who(), restored);
            assert.equal(
                (await client.send("/projects/" + projectId)).status,
                200,
            );
            assert.equal(
                (await client.who()).workspaces.some((w) =>
                    w.members.some((m) => m.id === executorId),
                ),
                false,
            );
            assert.equal(
                (
                    await db.pool.query(
                        "select from outbox join installation using(generation) where dispatched_at is null",
                    )
                ).rowCount,
                1,
            );
        } finally {
            await live.stop();
        }
    } finally {
        await db.stop();
    }
});

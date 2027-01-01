import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { unlink, stat } from "node:fs/promises";
import { nodeRegistration } from "../../shared/execution.ts";
import { toolFixture } from "../support/metering.ts";
import { rootForRecovery } from "../support/database.ts";
import { openDatabase } from "../../src/database/instance.ts";
import { createBackup } from "../../src/database/backup.ts";
import {
    issueRecoveryToken,
    resumeAccess,
    reviewAccess,
} from "../../src/database/recovery-access.ts";
import { readPrivate } from "../../src/database/storage.ts";
import {
    beginOrder,
    finishOrder,
    reserveOrder,
} from "../../src/metering/orders.ts";
import {
    settleRecovered,
    chargeReview,
    confirmCharges,
    reconcileInterrupted,
} from "../../src/metering/recovery.ts";
import { transaction } from "../../src/write.ts";
import { account, startApi, threePeople } from "../support/identity.ts";
import { selection, secondDraft } from "../support/delivery.ts";
import { executionFixture } from "../support/execution.ts";
import {
    authenticateExecutor,
    claimAction,
} from "../../src/execution/service.ts";
import { paymentBlocked } from "../../src/metering/budgets.ts";

for (const independent of [true, false])
    test(
        "S13 只读旧库与恢复点后新增订单，不复活旧授权 · " +
            (independent ? "独立流水一致" : "独立流水缺失"),
        async (t) => {
            const root = await rootForRecovery(t);
            let db = await openDatabase(root);
            try {
                const run = await toolFixture(t, db);
                const { a, api, workspaceId, node, outsiderId, lease, grant } =
                    run;
                const first = await grant(4);
                const reserved = await transaction(db.pool, (c) =>
                    reserveOrder(c, db, first),
                );
                const point = await createBackup(db, "manual");
                const second = await grant(6);
                const late = await transaction(db.pool, (c) =>
                    reserveOrder(c, db, second),
                );
                for (const [input, order, actualMicros] of [
                    [first, reserved, 3],
                    [second, late, 5],
                ] as const) {
                    await transaction(db.pool, (c) => beginOrder(c, db, input));
                    await transaction(db.pool, (c) =>
                        finishOrder(c, db, order.id, {
                            state: "settled",
                            proof: "已取得独立回执 " + input.operationId,
                            actualMicros,
                        }),
                    );
                }
                await a.write("/workspaces/" + workspaceId + "/disable", {
                    userId: outsiderId,
                });
                await a.write(
                    "/workspaces/" +
                        workspaceId +
                        "/execution/nodes/" +
                        node.id +
                        "/disable",
                    { operationId: crypto.randomUUID() },
                );
                await api.stop();
                if (!independent)
                    await unlink(join(root, "journal", "orders.jsonl"));
                await db.restore(point.id, true);
                assert.equal(
                    (await stat(join(root, "pgdata.before-2"))).mode & 0o777,
                    0o500,
                );
                db = await openDatabase(root);
                assert.equal(db.safeMode, true);
                await db.stop();
                db = await openDatabase(root);
                assert.equal(await db.ready(), false);
                const review = await reviewAccess(db);
                assert.equal(review.execution?.verified, independent);
                assert.equal(review.execution?.outcome.added, 1);
                assert.ok(
                    review.execution?.outcome.disabledNodes.includes(node.id),
                );
                assert.equal(
                    review.users.find((u) => u.userId === outsiderId)?.disabled,
                    true,
                );
                const expected = independent
                    ? ["settled", "settled"]
                    : ["unknown", "unknown"];
                const rows = await db.pool.query(
                    "select operation_id,state,actual_micros::int as cost from execution_orders order by id",
                );
                assert.deepEqual(
                    rows.rows.map((r) => r.operation_id),
                    [first.operationId, second.operationId],
                );
                assert.deepEqual(
                    rows.rows.map((r) => r.state),
                    expected,
                );
                assert.deepEqual(
                    rows.rows.map((r) => r.cost),
                    independent ? [3, 5] : [null, null],
                );
                assert.equal(
                    (
                        await db.pool.query(
                            "select state from execution_runs where id=$1",
                            [lease.runId],
                        )
                    ).rows[0].state,
                    "review",
                );
                assert.equal(
                    (
                        await db.pool.query(
                            "select from outbox where generation=2",
                        )
                    ).rowCount,
                    0,
                );
                await issueRecoveryToken(db);
                const users = review.users
                    .filter((u) => !u.disabled)
                    .map((u) => u.userId);
                const selection = {
                    generation: 2,
                    backupId: point.id,
                    userIds: users,
                    memberships: review.memberships
                        .filter((m) => users.includes(m.userId) && m.active)
                        .map(({ workspaceId, userId, role }) => ({
                            workspaceId,
                            userId,
                            role,
                        })),
                    projects: review.projects
                        .filter((p) => users.includes(p.userId))
                        .map(({ projectId, userId }) => ({
                            projectId,
                            userId,
                        })),
                };
                const token = await readPrivate(join(root, "recovery-token"));
                await assert.rejects(
                    resumeAccess(db, token, {
                        ...selection,
                        userIds: [...users, outsiderId],
                    }),
                    { code: "INVALID_RECOVERY_SELECTION" },
                );
                await resumeAccess(db, token, selection);
                await db.stop();
                db = await openDatabase(root);
                await reconcileInterrupted(db);
                const live = await startApi(db);
                try {
                    const owner = live.client();
                    await owner.write("/login", account("甲"));
                    const summary = await owner.read<{
                        needsConfirmation: boolean;
                        limitMicros: number;
                        blocked: boolean;
                    }>("/workspaces/" + workspaceId + "/metering");
                    assert.equal(summary.blocked, true);
                    assert.equal(summary.needsConfirmation, true);
                    assert.equal(summary.limitMicros, 0);
                } finally {
                    await live.stop();
                }
                await assert.rejects(
                    transaction(db.pool, (c) =>
                        authenticateExecutor(c, node.token!),
                    ),
                    { status: 401 },
                );
                const before = await chargeReview(db);
                assert.equal(before.verified, independent);
                assert.equal(before.unknown.length, independent ? 0 : 2);
                const approval = {
                    generation: db.generation,
                    installationId: db.id,
                    sequence: before.sequence,
                    checksum: before.checksum,
                    proof: "管理员逐项核对本机流水与原单",
                };
                await assert.rejects(
                    confirmCharges(db, { ...approval, generation: 1 }),
                );
                if (independent) await confirmCharges(db, approval);
                else await assert.rejects(confirmCharges(db, approval));
                assert.equal(
                    await transaction(db.pool, paymentBlocked, true),
                    !independent,
                );
                assert.equal(
                    (
                        await db.pool.query(
                            "select from execution_runs where state in ('queued','claimed','running')",
                        )
                    ).rowCount,
                    0,
                );
                assert.equal(
                    (
                        await db.pool.query(
                            "select count(*)::int n from execution_orders",
                        )
                    ).rows[0].n,
                    2,
                );
            } finally {
                await db.stop();
            }
        },
    );

async function resumeReviewed(db: Awaited<ReturnType<typeof openDatabase>>) {
    const review = await reviewAccess(db);
    await issueRecoveryToken(db);
    const users = review.users.filter((u) => !u.disabled).map((u) => u.userId);
    await resumeAccess(db, await readPrivate(join(db.root, "recovery-token")), {
        generation: db.generation,
        backupId: review.backupId,
        userIds: users,
        memberships: review.memberships
            .filter((m) => users.includes(m.userId) && m.active)
            .map(({ workspaceId, userId, role }) => ({
                workspaceId,
                userId,
                role,
            })),
        projects: review.projects
            .filter((p) => users.includes(p.userId))
            .map(({ projectId, userId }) => ({ projectId, userId })),
    });
}

test("S13 快照中排队的运行若实际已领取则保留范围待核对；确未领取才可停止", async (t) => {
    const root = await rootForRecovery(t);
    let db = await openDatabase(root);
    try {
        const run = await executionFixture(t, false, undefined, db);
        const { node, as, api, a, plan, path, action, registration } = run;
        const claim = await run.available();
        const secondFlow = await selection(run, "其他文本事项");
        const secondItem = await secondFlow.agree();
        const other = await a.write<{ id: string }>(
            secondFlow.path + "/execution/actions",
            {
                ...plan,
                agreementId: secondItem.agreementId,
                revision: secondItem.revision,
                operationId: crypto.randomUUID(),
                title: "仍在队列中",
            },
        );
        const beforeCreation = await createBackup(db, "manual");
        const dependent = await a.write<{ id: string }>(path + "/actions", {
            ...plan,
            operationId: crypto.randomUUID(),
            dependsOn: [action.id],
            title: "前置通过才激活",
        });
        const point = await createBackup(db, "manual");
        const first = await as(node, (c, p) => claimAction(c, p, claim));
        await run.send({
            ...first.lease,
            ...run.flow.candidate(secondDraft),
            sequence: 1,
            eventId: crypto.randomUUID(),
            attachmentIds: [],
        });
        const after = (await run.overview()).actions.find(
            (a) => a.id === dependent.id,
        )!.runs[0];
        const queued = await createBackup(db, "manual");
        await as(node, (c, p) =>
            claimAction(c, p, {
                actionId: dependent.id,
                operationId: crypto.randomUUID(),
                runId: after.id,
                generation: after.generation,
                authGeneration: after.authGeneration,
            }),
        );
        await a.write(
            run.root + "/capabilities/" + registration.id + "/disable",
            { operationId: crypto.randomUUID() },
        );
        await api.stop();
        // First restore the queued snapshot. The real claim is newer, so
        // neither this snapshot nor the older waiting one contains its event.
        await db.restore(queued.id, true);
        db = await openDatabase(root);
        assert.deepEqual(
            (await reviewAccess(db)).execution?.outcome.heldActions,
            [],
        );
        assert.equal(
            (
                await db.pool.query(
                    "select state from execution_runs where id=$1",
                    [after.id],
                )
            ).rows[0].state,
            "review",
        );
        await resumeReviewed(db);
        await db.stop();
        db = await openDatabase(root);
        await db.restore(beforeCreation.id, true);
        db = await openDatabase(root);
        assert.deepEqual(
            (await reviewAccess(db)).execution?.outcome.heldActions,
            [dependent.id],
        );
        assert.equal(
            (
                await db.pool.query(
                    "select from execution_actions where id=$1",
                    [dependent.id],
                )
            ).rowCount,
            0,
        );
        await resumeReviewed(db);
        await db.stop();
        db = await openDatabase(root);
        await db.restore(point.id, true);
        db = await openDatabase(root);
        const review = await reviewAccess(db);
        assert.ok(
            review.execution?.outcome.disabledCapabilities.includes(
                registration.id,
            ),
        );
        assert.equal(
            (
                await db.pool.query(
                    "select from execution_capabilities where id=$1 and disabled_at is not null",
                    [registration.id],
                )
            ).rowCount,
            1,
        );
        const rows = await db.pool.query(
            "select a.id,a.state as action,r.state as run from execution_actions a join execution_runs r on r.action_id=a.id order by a.id",
        );
        assert.deepEqual(rows.rows, [
            { id: action.id, action: "review", run: "review" },
            { id: other.id, action: "stopped", run: "stopped" },
        ]);
        assert.deepEqual(review.execution?.outcome.heldActions, [dependent.id]);
        await resumeReviewed(db);
        await db.stop();
        db = await openDatabase(root);
        // A new backup after manual resume has a hold but not the missing
        // run; the original backup has neither. Both must retain the fence.
        const resumed = await createBackup(db, "manual");
        for (const source of [point, resumed]) {
            await db.restore(source.id, true);
            db = await openDatabase(root);
            const again = await reviewAccess(db);
            assert.deepEqual(again.execution?.outcome.heldActions, [
                dependent.id,
            ]);
            assert.equal(
                (
                    await db.pool.query(
                        "select state from execution_actions where id=$1",
                        [dependent.id],
                    )
                ).rows[0].state,
                "review",
            );
            await resumeReviewed(db);
            await db.stop();
            db = await openDatabase(root);
        }
        const report = await chargeReview(db);
        const confirmation = {
            installationId: db.id,
            generation: db.generation,
            sequence: report.sequence,
            checksum: report.checksum,
            proof: "已逐项确认动作未产生其他副作用",
        };
        await assert.rejects(confirmCharges(db, confirmation), {
            code: "INVALID_ACTION_CONFIRMATION",
        });
        await confirmCharges(db, {
            ...confirmation,
            checkedActions: [dependent.id],
        });
        assert.equal(
            (
                await db.pool.query(
                    "select state from execution_actions where id=$1",
                    [dependent.id],
                )
            ).rows[0].state,
            "stopped",
        );
        assert.equal(
            (
                await db.pool.query(
                    "select from execution_recovery where authority is not null",
                )
            ).rowCount,
            0,
        );
    } finally {
        await db.stop();
    }
});

test("S13 安全模式改选备份仍按最后服务时的成员与交接记录复核", async (t) => {
    const root = await rootForRecovery(t);
    let db = await openDatabase(root);
    try {
        const blank = await createBackup(db, "manual");
        const {
            a,
            api,
            workspaceId,
            projectId,
            executorId,
            actorId,
            outsiderId,
        } = await threePeople(t, db);
        const access = "/projects/" + projectId + "/access";
        await a.write(access, { userId: executorId, grant: false });
        const selected = await createBackup(db, "manual");
        await a.write(access, { userId: executorId, grant: true });
        const team = "/workspaces/" + workspaceId;
        await a.write(team + "/owners", {
            operationId: crypto.randomUUID(),
            toId: executorId,
        });
        await a.write(team + "/transfer-project", {
            operationId: crypto.randomUUID(),
            projectId,
            toId: executorId,
        });
        await a.write(team + "/disable", { userId: outsiderId });
        await a.write(team + "/leave", { operationId: crypto.randomUUID() });
        await api.stop();
        await db.restore(blank.id, true);
        db = await openDatabase(root, "admin");
        assert.equal((await reviewAccess(db)).users.length, 0);
        await db.restore(selected.id, true);
        db = await openDatabase(root);
        const review = await reviewAccess(db);
        assert.equal(review.generation, 3);
        assert.deepEqual(review.execution?.outcome.successorGrants, [
            { projectId, userId: executorId },
        ]);
        assert.ok(
            review.projects.some(
                (p) => p.projectId === projectId && p.userId === executorId,
            ),
        );
        assert.equal(
            review.users.find((u) => u.userId === actorId)?.disabled,
            false,
        );
        assert.equal(
            review.users.find((u) => u.userId === outsiderId)?.disabled,
            true,
        );
        assert.deepEqual(
            review.memberships
                .filter((m) => m.workspaceId === workspaceId && m.active)
                .map((m) => [m.userId, m.role]),
            [[executorId, "owner"]],
        );
        assert.ok(
            review.execution?.outcome.roleChanges?.some(
                (c) =>
                    c.workspaceId === workspaceId &&
                    c.userId === executorId &&
                    c.role === "owner",
            ),
        );
        await resumeReviewed(db);
        await db.stop();
        db = await openDatabase(root);
        const current = await startApi(db);
        try {
            const successor = current.client();
            await successor.write("/login", account("乙"));
            const team = (await successor.who()).workspaces.find(
                (w) => w.id === workspaceId,
            );
            assert.equal(team?.role, "owner");
            assert.equal(team?.projects[0].ownerId, executorId);
            const former = current.client();
            await former.write("/login", account("甲"));
            assert.equal(
                (await former.who()).workspaces.some(
                    (w) => w.id === workspaceId,
                ),
                false,
            );
        } finally {
            await current.stop();
        }
    } finally {
        await db.stop();
    }
});

test("S13 恢复点之后才出现的工作区只补财务事实，不重建身份、不向外投递", async (t) => {
    const root = await rootForRecovery(t);
    let db = await openDatabase(root);
    try {
        const point = await createBackup(db, "manual");
        const { grant, api, action } = await toolFixture(t, db);
        const queued = await grant(3),
            sent = await grant(7);
        for (const intent of [queued, sent])
            await transaction(db.pool, (c) => reserveOrder(c, db, intent));
        await transaction(db.pool, (c) => beginOrder(c, db, sent));
        await api.stop();
        await db.restore(point.id, true);
        db = await openDatabase(root);
        await resumeReviewed(db);
        await db.stop();
        db = await openDatabase(root);
        await reconcileInterrupted(db);
        const summary = await chargeReview(db);
        assert.equal(summary.unknown.length, 1);
        const pending = summary.unknown[0];
        assert.equal(pending.operationId, sent.operationId);
        const cleared = await settleRecovered(db, {
            installationId: db.id,
            generation: db.generation,
            operationId: sent.operationId,
            orderId: pending.id,
            revision: pending.revision,
            resolution: "settled",
            actualMicros: 5,
            proof: "核对出站单 09171",
        });
        assert.equal(cleared.state, "settled");
        assert.deepEqual(
            (
                await db.pool.query(
                    "select state,actual_micros::int as bill from execution_orders order by id",
                )
            ).rows,
            [
                { state: "released", bill: 0 },
                { state: "settled", bill: 5 },
            ],
        );
        assert.equal(
            (await db.pool.query("select from workspaces")).rowCount,
            0,
        );
        assert.equal((await db.pool.query("select from outbox")).rowCount, 0);
        const final = await chargeReview(db);
        assert.equal(final.verified, true);
        assert.deepEqual(final.recovery?.outcome.heldActions, [action.id]);
        await confirmCharges(db, {
            installationId: db.id,
            generation: db.generation,
            sequence: final.sequence,
            checksum: final.checksum,
            proof: "核对仅保留订单的行动",
            checkedActions: [action.id],
        });
        assert.equal(
            (await db.pool.query("select from execution_actions")).rowCount,
            0,
        );
    } finally {
        await db.stop();
    }
});

test("S13 后续尝试产生的未知订单阻止按备份中较早的运行释放行动", async (t) => {
    const root = await rootForRecovery(t);
    let db = await openDatabase(root);
    try {
        const {
            a,
            runPath,
            send,
            lease,
            api,
            available,
            as,
            node,
            registration,
        } = await toolFixture(t, db);
        const point = await createBackup(db, "manual");
        const failed = await send({
            ...lease,
            eventId: crypto.randomUUID(),
            type: "fail",
            body: "未发出",
            effects: "none",
            sequence: 1,
        });
        await a.write(runPath(lease.runId) + "/commands", {
            operationId: crypto.randomUUID(),
            revision: failed.revision,
            type: "retry",
            reason: "修复后重试",
        });
        const next = await available();
        const retry = await as(node, (c, p) => claimAction(c, p, next));
        const input = {
            ...retry.lease,
            operationId: crypto.randomUUID(),
            kind: "tool" as const,
            providerId: registration.id,
            model: null,
            estimateMicros: 0,
            requestDigest: "1".repeat(64),
            approvalId: null,
        };
        await transaction(db.pool, (c) => reserveOrder(c, db, input));
        await transaction(db.pool, (c) => beginOrder(c, db, input));
        await api.stop();
        await db.restore(point.id, true);
        db = await openDatabase(root);
        await resumeReviewed(db);
        await db.stop();
        db = await openDatabase(root);
        await reconcileInterrupted(db);
        const { unknown } = await chargeReview(db);
        assert.equal(unknown[0].operationId, input.operationId);
        const current = await startApi(db);
        try {
            const owner = current.client();
            await owner.write("/login", account("甲"));
            const run = (
                await db.pool.query(
                    "select revision from execution_runs where id=$1",
                    [lease.runId],
                )
            ).rows[0];
            const command = {
                operationId: crypto.randomUUID(),
                revision: run.revision,
                type: "reconcile",
                result: "stopped",
                reason: "已经停止执行",
            };
            const url = runPath(lease.runId) + "/commands";
            const pending = await owner.post(url, command);
            assert.equal(pending.status, 422);
            assert.match(await pending.text(), /未核对的订单/);
            await settleRecovered(db, {
                installationId: db.id,
                generation: db.generation,
                operationId: input.operationId,
                orderId: unknown[0].id,
                revision: unknown[0].revision,
                resolution: "released",
                actualMicros: 0,
                proof: "上游核对未收费",
            });
            await owner.write(url, command);
            assert.equal(
                (
                    await db.pool.query(
                        "select state from execution_actions where id=$1",
                        [lease.actionId],
                    )
                ).rows[0].state,
                "stopped",
            );
        } finally {
            await current.stop();
        }
    } finally {
        await db.stop();
    }
});

test("S13 恢复到行动和能力登记之前，未核对路径继续冻结，已停用能力不能跨备份复活", async (t) => {
    const root = await rootForRecovery(t);
    let db = await openDatabase(root);
    try {
        const run = await executionFixture(t, false, undefined, db);
        const { a, api, grant, capability, plan, as } = run;
        const second = await selection(run, "重启时仍应保留核对范围");
        const item = await second.agree();
        const path = second.path + "/execution/actions";
        const caps = run.root + "/capabilities",
            nodes = run.root + "/nodes";
        const before = await createBackup(db, "manual");
        const definition = { ...capability, key: "docs.second" };
        const registration = await a.write(caps, {
            operationId: crypto.randomUUID(),
            capability: definition,
        });
        const next = {
            ...grant,
            operationId: crypto.randomUUID(),
            capabilities: [{ key: definition.key, version: 1 }],
        };
        const node = nodeRegistration.parse(await a.write(nodes, next));
        const registered = await createBackup(db, "manual");
        const work = {
            ...plan,
            revision: item.revision,
            agreementId: item.agreementId!,
            operationId: crypto.randomUUID(),
        };
        const action = await a.write(path, {
            ...work,
            capability: next.capabilities[0],
            nodeId: node.id,
        });
        const claim = await run.available(node);
        await as(node, (c, p) => claimAction(c, p, claim));
        await a.write(caps + "/" + registration.id + "/disable", {
            operationId: crypto.randomUUID(),
        });
        await api.stop();
        async function resume(id: string) {
            await db.restore(id, true);
            db = await openDatabase(root);
            await resumeReviewed(db);
            await db.stop();
            db = await openDatabase(root);
            const current = await startApi(db);
            const owner = current.client();
            await owner.write("/login", account("甲"));
            return { owner, stop: current.stop };
        }
        const first = await resume(before.id);
        try {
            const frozen = await first.owner.post(caps, {
                operationId: crypto.randomUUID(),
                capability: { ...definition, name: "同版本改名" },
            });
            assert.equal(frozen.status, 409);
            await first.owner.write(caps, {
                operationId: crypto.randomUUID(),
                capability: { ...definition, version: 2 },
            });
            const fresh = await first.owner.write(nodes, {
                ...grant,
                operationId: crypto.randomUUID(),
            });
            const replacement = {
                ...work,
                operationId: crypto.randomUUID(),
                nodeId: fresh.id,
            };
            const rejected = await first.owner.post(path, replacement);
            assert.equal(rejected.status, 422);
            assert.match(await rejected.text(), /已有行动占用此写入范围/);
            const report = await chargeReview(db);
            assert.deepEqual(report.recovery?.outcome.heldActions, [action.id]);
            await confirmCharges(db, {
                installationId: db.id,
                generation: db.generation,
                sequence: report.sequence,
                checksum: report.checksum,
                checkedActions: [action.id],
                proof: "核对原单及停止回执",
            });
            await first.owner.write(path, replacement);
        } finally {
            await first.stop();
        }
        const again = await resume(registered.id);
        try {
            const denied = await again.owner.post(nodes, {
                ...next,
                operationId: crypto.randomUUID(),
            });
            assert.equal(denied.status, 404);
            assert.equal(
                (
                    await db.pool.query(
                        "select from execution_capabilities where id=$1 and disabled_at is not null",
                        [registration.id],
                    )
                ).rowCount,
                1,
            );
        } finally {
            await again.stop();
        }
    } finally {
        await db.stop();
    }
});

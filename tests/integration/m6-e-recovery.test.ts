import assert from "node:assert/strict";
import test from "node:test";
import { readFile, readdir } from "node:fs/promises";
import {
    branchApproval,
    branchHistory,
    branchObservation,
    branchRecord,
    recoveredBranches,
} from "../../shared/branches.ts";
import type { Receipt } from "../../shared/items.ts";
import { createBackup } from "../../src/database/backup.ts";
import { openDatabase } from "../../src/database/instance.ts";
import { reviewAccess } from "../../src/database/recovery-access.ts";
import { rootForRecovery } from "../support/database.ts";
import {
    account,
    rejected,
    startApi,
    threePeople,
} from "../support/identity.ts";
import { localForge } from "../support/m6-e-forge.ts";
import { resumeReviewed } from "../support/recover.ts";

test("S13 · 恢复至检出与派发之间，未明目标跨空快照保留，缺少流水时显式冻结", async (t) => {
    const { state, repository, baseline, git } = await localForge(t);
    const root = await rootForRecovery(t);
    let db = await openDatabase(root);
    try {
        const blank = await createBackup(db, "manual");
        const { api, a, scope, actorId } = await threePeople(t, db);
        const { id, revision } = await a.write<Receipt>("/items", {
            ...scope,
            operationId: crypto.randomUUID(),
            title: "恢复后只查远程分支",
        });
        const beforeCheckout = await createBackup(db, "manual");
        const prefix = `/items/${id}/git/checkouts`;
        const checkout = await a.write(prefix, {
            operationId: crypto.randomUUID(),
            revision,
            repository,
            ref: "main",
            paths: { allow: ["src/"], deny: [] },
        });
        const path = `${prefix}/${checkout.id}/branches`;
        const intent = {
            operationId: crypto.randomUUID(),
            revision,
            baseline,
            branch: "fix/recovered",
        };
        const pending = branchApproval.parse(
            await a.write(path, {
                ...intent,
                operationId: crypto.randomUUID(),
                branch: "fix/pre-restore",
            }),
        );
        const point = await createBackup(db, "manual");
        const approval = branchApproval.parse(await a.write(path, intent));
        const detail = path + "/" + approval.id;
        state.drop = true;
        const observed = branchRecord.parse(
            await a.write(detail + "/confirm", {
                operationId: crypto.randomUUID(),
                approval,
            }),
        );
        assert.equal(observed.status, "unknown");
        assert.equal(git("rev-parse", "refs/heads/fix/recovered"), baseline);
        git("update-ref", "-d", "refs/heads/fix/recovered");
        await api.stop();
        await db.restore(blank.id, true);
        db = await openDatabase(root, "admin");
        assert.equal(
            (await reviewAccess(db)).execution?.outcome.heldBranches,
            1,
        );
        await db.restore(point.id, true);
        db = await openDatabase(root);
        await resumeReviewed(db);
        await db.stop();
        db = await openDatabase(root);
        const restored = await startApi(db);
        try {
            const owner = restored.client(),
                other = restored.client();
            await owner.write("/login", account("甲"));
            await other.write("/login", account("乙"));
            await rejected(await other.send(detail), 404, "NOT_FOUND");
            const history = branchHistory.parse(await owner.read(path));
            assert.equal(history.frozen, false);
            assert.equal(history.canCreate, true);
            const fresh = branchApproval.parse(
                await owner.write(path, {
                    ...intent,
                    operationId: crypto.randomUUID(),
                    branch: pending.branch,
                }),
            );
            assert.ok(fresh.generation > pending.generation);
            assert.ok(Date.parse(pending.expiresAt) > Date.now());
            await rejected(
                await owner.post(path + "/" + pending.id + "/confirm", {
                    operationId: crypto.randomUUID(),
                    approval: pending,
                }),
                409,
                "BRANCH_STALE",
            );
            assert.equal(state.writes, 1);
            assert.equal(git("for-each-ref", "refs/heads/fix/pre-restore"), "");
            t.diagnostic(
                "恢复后可重新预授权，原代次未过期授权 409 BRANCH_STALE，远端写入不增、引用不存在",
            );
            assert.equal(history.records[0].approval.id, approval.id);
            assert.equal(history.records[0].actorId, actorId);
            const lookup = branchObservation.parse(await owner.read(detail));
            assert.equal(lookup.status, "unknown");
            assert.equal(lookup.head, null);
            const retry = branchApproval.parse(
                await owner.write(path, {
                    ...intent,
                    operationId: crypto.randomUUID(),
                }),
            );
            assert.equal(
                (
                    await owner.post(`${path}/${retry.id}/confirm`, {
                        approval: retry,
                        operationId: crypto.randomUUID(),
                    })
                ).status,
                409,
            );
            assert.equal(state.writes, 1);
        } finally {
            await restored.stop();
        }
        // Restore before the checkout existed, then recreate its exact digest.
        await db.restore(beforeCheckout.id, true);
        db = await openDatabase(root);
        await resumeReviewed(db);
        await db.stop();
        db = await openDatabase(root);
        const earlier = await startApi(db);
        try {
            const owner = earlier.client();
            await owner.write("/login", account("甲"));
            await rejected(await owner.send(detail), 404, "NOT_FOUND");
            const recovery = `/items/${id}/git/recovered-branches`;
            const recoveredDetail = recovery + "/" + approval.id;
            const successor = earlier.client();
            await successor.write("/login", account("乙"));
            await rejected(await successor.send(recovery), 404, "NOT_FOUND");
            await rejected(
                await successor.send(recoveredDetail),
                404,
                "NOT_FOUND",
            );
            const unrelated = await owner.write("/items", {
                ...scope,
                operationId: crypto.randomUUID(),
                title: "不可跨事项核对",
            });
            await rejected(
                await owner.send(
                    `/items/${unrelated.id}/git/recovered-branches/${approval.id}`,
                ),
                404,
                "NOT_FOUND",
            );
            const advanced = git("rev-parse", "repair");
            git("update-ref", "refs/heads/main", advanced);
            const records = recoveredBranches.parse(await owner.read(recovery));
            assert.equal(records[0].repository, repository);
            assert.equal(records[0].ref, "refs/heads/main");
            assert.equal(records[0].approval.baseline, baseline);
            assert.equal(records[0].approval.id, approval.id);
            const onlyRead = branchObservation.parse(
                await owner.read(recoveredDetail),
            );
            assert.equal(onlyRead.status, "unknown");
            assert.equal(onlyRead.head, null);
            assert.equal(onlyRead.actorId, actorId);
            assert.equal(
                (
                    await db.pool.query(
                        "select from git_checkouts where item_id=$1",
                        [id],
                    )
                ).rowCount,
                0,
            );
            assert.equal(
                (
                    await db.pool.query(
                        "select from git_branch_approvals where id=$1",
                        [approval.id],
                    )
                ).rowCount,
                0,
            );
            const allowlist = process.env.SIDDHI_GIT_REPOSITORIES!;
            process.env.SIDDHI_GIT_REPOSITORIES = "[]";
            try {
                assert.deepEqual(await owner.read(recovery), []);
                await rejected(
                    await owner.send(recoveredDetail),
                    404,
                    "NOT_FOUND",
                );
            } finally {
                process.env.SIDDHI_GIT_REPOSITORIES = allowlist;
            }
            const moved = await owner.write(prefix, {
                operationId: crypto.randomUUID(),
                revision,
                repository,
                ref: "main",
                paths: { allow: ["src/"], deny: [] },
            });
            const movedPath = prefix + "/" + moved.id + "/branches";
            assert.deepEqual(
                branchHistory.parse(await owner.read(movedPath)).records,
                [],
            );
            const replay = branchApproval.parse(
                await owner.write(movedPath, {
                    ...intent,
                    baseline: advanced,
                    operationId: crypto.randomUUID(),
                }),
            );
            assert.equal(
                (
                    await owner.post(movedPath + "/" + replay.id + "/confirm", {
                        operationId: crypto.randomUUID(),
                        approval: replay,
                    })
                ).status,
                409,
            );
            assert.equal(
                branchObservation.parse(await owner.read(recoveredDetail))
                    .approval.baseline,
                baseline,
            );
            assert.equal(state.writes, 1);
            git("update-ref", "refs/heads/main", baseline);
            const recreate = async (allow: string[]) => {
                const row = await owner.write(prefix, {
                    operationId: crypto.randomUUID(),
                    revision,
                    repository,
                    ref: "main",
                    paths: { allow, deny: [] },
                });
                assert.notEqual(row.id, checkout.id);
                return prefix + "/" + row.id + "/branches";
            };
            const otherScope = await recreate(["src/save.ts"]);
            assert.deepEqual(
                branchHistory.parse(await owner.read(otherScope)).records,
                [],
            );
            await rejected(
                await owner.send(otherScope + "/" + approval.id),
                404,
                "NOT_FOUND",
            );
            const replaced = await recreate(["src/"]);
            const history = branchHistory.parse(await owner.read(replaced));
            assert.equal(history.records[0].approval.id, approval.id);
            const lookup = branchObservation.parse(
                await owner.read(replaced + "/" + approval.id),
            );
            assert.equal(lookup.actorId, actorId);
            assert.equal(lookup.status, "unknown");
            assert.equal(lookup.head, null);
            const next = branchApproval.parse(
                await owner.write(replaced, {
                    ...intent,
                    operationId: crypto.randomUUID(),
                }),
            );
            assert.equal(
                (
                    await owner.post(replaced + "/" + next.id + "/confirm", {
                        approval: next,
                        operationId: crypto.randomUUID(),
                    })
                ).status,
                409,
            );
            assert.equal(state.writes, 1);
        } finally {
            await earlier.stop();
        }
        await db.pool.query(
            "update metering_journal set blocked='JOURNAL_UNTRUSTED'",
        );
        await db.restore(point.id, true);
        db = await openDatabase(root);
        assert.equal(
            (await reviewAccess(db)).execution?.outcome.branchesFrozen,
            true,
        );
        await resumeReviewed(db);
        await db.stop();
        db = await openDatabase(root);
        const frozen = await startApi(db);
        try {
            const owner = frozen.client();
            await owner.write("/login", account("甲"));
            const history = branchHistory.parse(await owner.read(path));
            assert.equal(history.frozen, true);
            assert.equal(history.canCreate, false);
            assert.equal(
                branchObservation.parse(await owner.read(detail)).head,
                null,
            );
            assert.equal(
                (
                    await owner.post(path, {
                        ...intent,
                        branch: "fix/another",
                        operationId: crypto.randomUUID(),
                    })
                ).status,
                422,
            );
            assert.equal(state.writes, 1);
        } finally {
            await frozen.stop();
        }
    } finally {
        await db.stop();
    }
});

test("S13 · 已核验恢复的旧版升级可建立分支，未核验、显式冻结或缺少流水不可解冻", async (t) => {
    const migrations = new URL("../../reylo/migrations/", import.meta.url);
    const file = (await readdir(migrations)).find((entry) =>
        entry.endsWith("_initialize_branch_recovery.sql"),
    );
    assert.ok(file);
    const migrate = await readFile(new URL(file, migrations), "utf8");
    const { repository, baseline, state } = await localForge(t);
    const root = await rootForRecovery(t);
    let db = await openDatabase(root);
    try {
        const { api, a, scope } = await threePeople(t, db);
        const { id, revision } = await a.write<Receipt>("/items", {
            ...scope,
            operationId: crypto.randomUUID(),
            title: "已审核旧恢复代次",
        });
        const prefix = `/items/${id}/git/checkouts`;
        const checkout = await a.write(prefix, {
            operationId: crypto.randomUUID(),
            revision,
            repository,
            ref: "main",
            paths: { allow: ["src/"], deny: [] },
        });
        const path = prefix + "/" + checkout.id + "/branches";
        const point = await createBackup(db, "manual");
        await api.stop();
        await db.restore(point.id, true);
        db = await openDatabase(root);
        await resumeReviewed(db);
        await db.stop();
        db = await openDatabase(root);
        const restored = await startApi(db);
        try {
            const owner = restored.client();
            await owner.write("/login", account("甲"));
            const history = async () =>
                branchHistory.parse(await owner.read(path));
            const legacy =
                "update execution_recovery set outcome=outcome-'branchesFrozen'-'heldBranches' where epoch=(select generation from installation)";
            await db.pool.query(legacy);
            await db.pool.query("update execution_recovery set verified=false");
            await db.pool.query(migrate);
            assert.equal((await history()).canCreate, false);
            await db.pool.query("update execution_recovery set verified=true");
            assert.equal((await history()).frozen, true);
            await db.pool.query(
                "update metering_journal set blocked='JOURNAL_UNTRUSTED'",
            );
            await db.pool.query(migrate);
            await db.pool.query("update metering_journal set blocked=null");
            assert.equal((await history()).frozen, true);
            await db.pool.query(
                `update execution_recovery set outcome=outcome || '{"branchesFrozen":true}'::jsonb`,
            );
            await db.pool.query(migrate);
            assert.equal((await history()).frozen, true);
            await db.pool.query(legacy);
            await db.pool.query(migrate);
            assert.equal((await history()).canCreate, true);
            const approval = branchApproval.parse(
                await owner.write(path, {
                    operationId: crypto.randomUUID(),
                    revision,
                    baseline,
                    branch: "fix/upgrade",
                }),
            );
            const result = branchRecord.parse(
                await owner.write(path + "/" + approval.id + "/confirm", {
                    operationId: crypto.randomUUID(),
                    approval,
                }),
            );
            assert.equal(result.status, "created");
            assert.equal(state.writes, 1);
            await db.pool.query(legacy);
            await db.pool.query(migrate);
            assert.equal((await history()).frozen, true);
        } finally {
            await restored.stop();
        }
    } finally {
        await db.stop();
    }
});

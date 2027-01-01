import assert from "node:assert/strict";
import { chmod } from "node:fs/promises";
import test from "node:test";
import {
    branchApproval,
    branchHistory,
    branchObservation,
    branchRecord,
    type BranchApproval,
} from "../../shared/branches.ts";
import type { Receipt } from "../../shared/items.ts";
import { database } from "../support/database.ts";
import { threePeople, rejected } from "../support/identity.ts";
import { localForge } from "../support/m6-e-forge.ts";

test("S05/S07/S13 · 分支授权绑定事项、代次与固定提交，创建一次，丢回执只查远程", async (t) => {
    const { state, repository, baseline, git, token, tokenFile } =
        await localForge(t);
    const db = await database(t);
    const { a, b, c, scope, projectId, actorId, executorId } =
        await threePeople(t, db);
    const { id, revision } = await a.write<Receipt>("/items", {
        ...scope,
        operationId: crypto.randomUUID(),
        title: "从事项建立工作分支",
    });
    const prefix = `/items/${id}/git/checkouts`;
    const checkout = await a.write(prefix, {
        operationId: crypto.randomUUID(),
        revision,
        repository,
        ref: "main",
        paths: { allow: ["src/"], deny: [] },
    });
    const branches = `${prefix}/${checkout.id}/branches`;
    const intent = (branch: string) => ({
        operationId: crypto.randomUUID(),
        branch,
        baseline,
        revision,
    });
    const preview = async (branch: string) =>
        branchApproval.parse(await a.write(branches, intent(branch)));
    const confirm = (approval: BranchApproval) =>
        `${branches}/${approval.id}/confirm`;
    const body = (approval: BranchApproval) => ({
        operationId: crypto.randomUUID(),
        approval,
    });
    for (const branch of [
        "refs/heads/main",
        "siddhi/hosted",
        "HEAD",
        "a..b",
        "../main",
        "-f",
        baseline,
    ])
        assert.equal((await a.post(branches, intent(branch))).status, 400);
    assert.equal((await a.post(branches, intent("main"))).status, 422);
    const empty = await a.write(prefix, {
        operationId: crypto.randomUUID(),
        revision,
        repository,
        ref: "main",
        paths: { allow: [], deny: [] },
    });
    const emptyPath = prefix + "/" + empty.id;
    assert.deepEqual(await a.read(emptyPath + "/source"), {
        baseline,
        files: [],
    });
    await rejected(
        await a.send(emptyPath + "/source?path=src%2Fsave.ts"),
        404,
        "NOT_FOUND",
    );
    assert.equal(
        branchHistory.parse(await a.read(emptyPath + "/branches")).canCreate,
        false,
    );
    assert.equal(
        (await a.post(emptyPath + "/branches", intent("fix/empty"))).status,
        422,
    );
    const plan = intent("fix/once");
    await rejected(await b.post(branches, plan), 404, "NOT_FOUND");
    await rejected(await c.send(branches), 404, "NOT_FOUND");
    const approval = branchApproval.parse(await a.write(branches, plan));
    assert.deepEqual(await a.write(branches, plan), approval);
    assert.ok(!JSON.stringify(approval).includes(token));
    assert.equal(approval.baseline, baseline);
    assert.equal(approval.repository, repository);
    assert.equal(approval.itemId, id);
    const request = body(approval);
    await rejected(await b.post(confirm(approval), request), 404, "NOT_FOUND");
    for (const change of [
        { branch: "other" },
        { revision: revision + 1 },
        { baseline: git("rev-parse", "repair") },
        { generation: approval.generation + 1 },
        { repository: repository + "-other" },
    ])
        assert.equal(
            (await a.post(confirm(approval), body({ ...approval, ...change })))
                .status,
            409,
        );
    assert.equal(state.writes, 0);
    const first = await Promise.all([
        a.write(confirm(approval), request),
        a.write(confirm(approval), request),
    ]);
    assert.ok(
        first.some((row) => branchRecord.parse(row).status === "created"),
    );
    assert.equal(git("rev-parse", "refs/heads/fix/once"), baseline);
    assert.equal(
        branchRecord.parse(await a.write(confirm(approval), request)).status,
        "created",
    );
    assert.equal((await a.post(confirm(approval), body(approval))).status, 409);
    // A later deletion changes the observation, not the completed receipt.
    git("update-ref", "-d", "refs/heads/fix/once");
    const gone = branchObservation.parse(
        await a.read(branches + "/" + approval.id),
    );
    assert.equal(gone.status, "created");
    assert.equal(gone.head, null);
    const duplicate = await preview("fix/once");
    assert.equal(
        (await a.post(confirm(duplicate), body(duplicate))).status,
        409,
    );
    const occupied = await preview("repair");
    const repair = git("rev-parse", "repair");
    assert.equal(
        branchRecord.parse(await a.write(confirm(occupied), body(occupied)))
            .status,
        "blocked",
    );
    assert.equal(git("rev-parse", "repair"), repair);
    const moved = await preview("fix/moved");
    git("update-ref", "refs/heads/main", repair);
    assert.equal(
        branchRecord.parse(await a.write(confirm(moved), body(moved))).status,
        "blocked",
    );
    git("update-ref", "refs/heads/main", baseline);
    // A broken audit link is a different rejection from an intact, expired grant.
    const inconsistent = await preview("fix/inconsistent");
    await db.pool.query(
        "update git_branch_approvals set generation=generation+1 where id=$1",
        [inconsistent.id],
    );
    await rejected(
        await a.post(confirm(inconsistent), body(inconsistent)),
        404,
        "NOT_FOUND",
    );
    const changedTime = await preview("fix/inconsistent-expiry");
    await db.pool.query(
        "update git_branch_approvals set expires_at=now()-interval '1 second' where id=$1",
        [changedTime.id],
    );
    await rejected(
        await a.post(confirm(changedTime), body(changedTime)),
        404,
        "NOT_FOUND",
    );
    const lost = await preview("fix/denied");
    await chmod(tokenFile, 0o644);
    assert.equal((await a.post(confirm(lost), body(lost))).status, 409);
    await chmod(tokenFile, 0o600);
    await db.pool.query(
        "delete from project_members where user_id=$1 and project_id=$2",
        [actorId, projectId],
    );
    await rejected(await a.post(confirm(lost), body(lost)), 404, "NOT_FOUND");
    await db.pool.query(
        "insert into project_members(workspace_id,project_id,user_id) values($1,$2,$3)",
        [scope.workspaceId, projectId, actorId],
    );
    assert.equal((await a.post(confirm(lost), body(lost))).status, 409);
    assert.equal(state.writes, 1);
    state.drop = true;
    const unknown = await preview("fix/check");
    const send = body(unknown);
    const result = branchRecord.parse(await a.write(confirm(unknown), send));
    assert.equal(result.status, "unknown");
    assert.deepEqual(await a.write(confirm(unknown), send), result);
    const read = branches + "/" + unknown.id;
    assert.equal(branchObservation.parse(await a.read(read)).head, baseline);
    git("update-ref", "-d", "refs/heads/fix/check");
    assert.equal(branchObservation.parse(await a.read(read)).head, null);
    const retry = await preview("fix/check");
    assert.equal((await a.post(confirm(retry), body(retry))).status, 409);
    assert.equal(state.writes, 2);
    const history = branchHistory.parse(await a.read(branches));
    assert.ok(
        history.records.some(
            (record) =>
                record.status === "unknown" &&
                record.approval.id === unknown.id,
        ),
    );
    assert.ok(!JSON.stringify(history).includes(token));
    assert.equal(
        (
            await db.pool.query(
                "select from audit where command='git.branch.confirm' and resource_id=$1",
                [unknown.id],
            )
        ).rowCount,
        1,
    );
    const pending = await preview("fix/pending");
    // Shorten only the last preview's lifetime in this disposable database.
    // Let PostgreSQL issue and expire it, leaving both signed values intact.
    await db.pool.query(
        "alter table git_branch_approvals alter column expires_at set default clock_timestamp() + interval '1 second'",
    );
    const expired = await preview("fix/expired");
    await db.pool.query(
        "select pg_sleep(greatest(0, extract(epoch from expires_at - clock_timestamp()))) from git_branch_approvals where id=$1",
        [expired.id],
    );
    await rejected(
        await a.post(confirm(expired), body(expired)),
        409,
        "BRANCH_STALE",
    );
    assert.equal(state.writes, 2);
    assert.equal(git("for-each-ref", "refs/heads/fix/expired"), "");
    t.diagnostic("过期原授权 409 BRANCH_STALE，远端写入不增、引用不存在");
    await a.write(`/items/${id}/transfer-owner`, {
        operationId: crypto.randomUUID(),
        revision,
        toId: executorId,
        progress: "建分支请求丢失回执",
        blockers: "当前未查到",
        next: "只核对原单",
    });
    await rejected(await a.send(read), 404, "NOT_FOUND");
    await rejected(await c.send(read), 404, "NOT_FOUND");
    const transferred = branchHistory.parse(await b.read(branches));
    assert.equal(
        transferred.records.find((row) => row.approval.id === unknown.id)
            ?.actorId,
        actorId,
    );
    assert.ok(
        !transferred.records.some((row) => row.approval.id === pending.id),
    );
    const observed = branchObservation.parse(await b.read(read));
    assert.equal(observed.actorId, actorId);
    assert.equal(observed.status, "unknown");
    assert.equal(observed.head, null);
    await rejected(
        await b.post(confirm(pending), body(pending)),
        404,
        "NOT_FOUND",
    );
    assert.equal(state.writes, 2);
});

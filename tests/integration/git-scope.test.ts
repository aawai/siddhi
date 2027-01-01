import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gitOverview } from "../../shared/git.ts";
import { gitReferences } from "../../shared/git-reference.ts";
import { rejected } from "../support/identity.ts";
import { claimAction, getReceipt } from "../../src/execution/service.ts";
import { storeRunPatch, withRunWorkspace } from "../../src/git/run-patch.ts";
import { validateGitRevision } from "../../src/git/service.ts";
import { transaction } from "../../src/write.ts";
import { executionFixture } from "../support/execution.ts";
import { softwareFixture } from "../support/git.ts";

const id = () => crypto.randomUUID();
test("S07/S08 · 检出与行动双重门禁，重放、篡改和接回均不能替换冻结补丁", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "siddhi-scope-"));
    const old = process.env.SIDDHI_GIT_REPOSITORIES;
    t.after(async () => {
        if (old === undefined) delete process.env.SIDDHI_GIT_REPOSITORIES;
        else process.env.SIDDHI_GIT_REPOSITORIES = old;
        await rm(root, { recursive: true, force: true });
    });
    const { remote, baseline, source } = await softwareFixture(root, true);
    process.env.SIDDHI_GIT_REPOSITORIES = JSON.stringify([remote]);
    const git = (...args: string[]) =>
        execFileSync("git", args, {
            cwd: source,
            encoding: "utf8",
            env: {
                PATH: process.env.PATH,
                HOME: root,
                GIT_CONFIG_NOSYSTEM: "1",
                GIT_CONFIG_GLOBAL: "/dev/null",
            },
        });
    const commit = git("rev-parse", "repair").trim();
    const patch = git("diff", "main", "repair");
    const f = await executionFixture(t, false, {
        capability: {
            permissions: ["git", "read", "submit"],
            inputs: ["document", "git"],
            outputs: ["patch"],
        },
    });
    const { a, db, as, node, runPath, item, plan, actorId } = f;
    const { pool } = db;
    const queued = (await f.overview()).actions[0].runs[0];
    await a.write(runPath(queued.id) + "/commands", {
        operationId: id(),
        type: "pause",
        revision: queued.revision,
        reason: "准备代码工作区",
    });
    const url = f.flow.path + "/git";
    const snapshot = async () => gitOverview.parse(await a.read(url));
    const { id: checkoutId } = await a.write(url + "/checkouts", {
        operationId: id(),
        revision: item.revision,
        repository: remote,
        ref: "main",
        paths: { allow: ["src/", "test/"], deny: ["src/keys"] },
    });
    const checkout = (await snapshot()).checkouts[0];
    const paths = { allow: ["src/"], deny: ["src/keys", "src/private"] };
    await a.write(f.path + "/actions", {
        ...plan,
        operationId: id(),
        paths,
        materials: [{ type: "git", id: checkoutId, digest: checkout.digest }],
    });
    const claim = await f.available();
    const { lease } = await as(node, (client, principal) =>
        claimAction(client, principal, claim),
    );
    const principal = await as(node, async (_, p) => p);
    const other = await as(f.second, async (_, p) => p);
    const payload = { checkoutId, baseline, patch };
    const store = (value: typeof payload, operationId = id()) =>
        storeRunPatch(pool, principal, lease, operationId, value);
    await assert.rejects(storeRunPatch(pool, other, lease, id(), payload), {
        status: 404,
    });
    await assert.rejects(
        storeRunPatch(
            pool,
            principal,
            { ...lease, generation: lease.generation + 1 },
            id(),
            payload,
        ),
        { status: 409 },
    );
    await assert.rejects(store({ ...payload, baseline: commit }), {
        code: "GIT_BASELINE",
    });
    await assert.rejects(store({ ...payload, checkoutId: id() }), {
        status: 404,
    });
    const forged = {
        ...payload,
        files: [{ path: "src/save.ts", status: "M" }],
    };
    await assert.rejects(store(forged), { status: 422 });
    const add = (path: string, mode = "100644") =>
        `diff --git a/${path} b/${path}\nnew file mode ${mode}\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+target\n`;
    const move = (from: string, to: string) =>
        `diff --git a/${from} b/${to}\nsimilarity index 100%\nrename from ${from}\nrename to ${to}\n`;
    for (const bad of [
        patch + add("test/extra.ts"),
        patch + add("src/keys"),
        patch + add("src/private"),
        patch + add("src/link", "120000"),
        move("test/recovery.ts", "src/from-test.ts"),
        move("src/save.ts", "test/from-src.ts"),
    ])
        await assert.rejects(store({ ...payload, patch: bad }), {
            status: 422,
        });
    assert.deepEqual((await snapshot()).revisions, []);
    const operationId = id();
    const [first, replay] = await Promise.all([
        store(payload, operationId),
        store(payload, operationId),
    ]);
    assert.deepEqual(first, replay);
    assert.deepEqual(
        await as(node, (client, p) => getReceipt(client, p, { operationId })),
        first,
    );
    assert.equal((await snapshot()).revisions.length, 1);
    const rejectManual = async () => {
        assert.deepEqual(
            gitReferences.parse(await f.b.read(url + "/revisions")),
            [],
        );
        await rejected(
            await f.flow.post(f.b, {
                ...f.flow.candidate("未经采纳的补丁"),
                gitRevisionId: first.id,
            }),
            404,
            "NOT_FOUND",
        );
    };
    await rejectManual();
    await assert.rejects(
        store({ ...payload, patch: add("src/new.ts") }, operationId),
        { code: "IDEMPOTENCY_CONFLICT" },
    );
    const second = await storeRunPatch(pool, principal, lease, id(), {
        checkoutId,
        baseline,
        commit,
    });
    assert.equal(first.digest, second.digest);
    const validate = (runId = lease.runId) =>
        transaction(pool, (client) =>
            validateGitRevision(
                client,
                actorId,
                item.id,
                first.id,
                paths,
                runId,
            ),
        );
    const frozen = await validate();
    await assert.rejects(validate(id()), { status: 404 });
    await pool.query("update git_revisions set patch=patch||'x' where id=$1", [
        first.id,
    ]);
    await assert.rejects(validate(), { code: "GIT_INTEGRITY" });
    await pool.query("update git_revisions set patch=$2,files=$3 where id=$1", [
        first.id,
        frozen.patch,
        JSON.stringify([{ status: "A", path: "src/new.ts" }]),
    ]);
    await assert.rejects(validate(), { code: "GIT_INTEGRITY" });
    await pool.query("update git_revisions set files=$2 where id=$1", [
        first.id,
        JSON.stringify(frozen.files),
    ]);
    await pool.query("update git_checkouts set ref='repair' where id=$1", [
        checkoutId,
    ]);
    await assert.rejects(store(payload), { code: "GIT_INTEGRITY" });
    await pool.query("update git_checkouts set ref=$2 where id=$1", [
        checkoutId,
        checkout.ref,
    ]);
    await assert.rejects(
        withRunWorkspace(
            pool,
            principal,
            lease,
            ["test/recovery.ts"],
            async (dir) => {
                await writeFile(join(dir, "src/save.ts"), "late work");
                const run = (await f.overview()).actions
                    .flatMap((action) => action.runs)
                    .find((r) => r.id === lease.runId)!;
                await a.write(runPath(run.id) + "/commands", {
                    operationId: id(),
                    type: "takeback",
                    revision: run.revision,
                    reason: "接回",
                });
            },
        ),
        { status: 409 },
    );
    await assert.rejects(store(payload, operationId), { status: 409 });
    await assert.rejects(store(payload), { status: 409 });
    assert.equal((await snapshot()).revisions.length, 2);
    await rejectManual();
    assert.equal((await f.flow.read()).candidateId, item.candidateId);
});

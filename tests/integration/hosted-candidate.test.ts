import assert from "node:assert/strict";
import { randomUUID as id } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { executionOverview } from "../../shared/execution.ts";
import { gitOverview } from "../../shared/git.ts";
import { softwareCapability } from "../../shared/hosted.ts";
import { claimAction, listActions } from "../../src/execution/service.ts";
import { withCandidate } from "../../src/git/repository.ts";
import { storeRunPatch, withRunWorkspace } from "../../src/git/run-patch.ts";
import { validateGitRevision } from "../../src/git/service.ts";
import { transaction } from "../../src/write.ts";
import { softwareFixture } from "../support/git.ts";
import { modelFixture } from "../support/models.ts";

test("S07/S08 · 托管补丁绑定可重建提交，接回只保留通过门禁的未提交差异", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "siddhi-hosted-"));
    const old = process.env.SIDDHI_GIT_REPOSITORIES;
    t.after(async () => {
        if (old === undefined) delete process.env.SIDDHI_GIT_REPOSITORIES;
        else process.env.SIDDHI_GIT_REPOSITORIES = old;
        await rm(root, { recursive: true, force: true });
    });
    const { remote, baseline } = await softwareFixture(root);
    process.env.SIDDHI_GIT_REPOSITORIES = JSON.stringify([remote]);
    const f = await modelFixture(t);
    const {
        db: { pool },
        a,
        plan,
        flow,
        actorId,
    } = f;
    const url = flow.path + "/git";
    const snapshot = async () => gitOverview.parse(await a.read(url));
    await a.write(url + "/checkouts", {
        operationId: id(),
        revision: plan.revision,
        repository: remote,
        ref: "main",
        paths: { allow: ["src/", "test/"], deny: [] },
    });
    const [checkout] = (await snapshot()).checkouts;
    await a.write(f.space + "/execution/capabilities", {
        operationId: id(),
        capability: softwareCapability,
    });
    const { key, version } = softwareCapability;
    const paths = { allow: ["src/"], deny: ["src/private/"] };
    const { principal } = await f.enqueue({
        ...plan,
        capability: { key, version },
        paths,
        materials: [{ type: "git", id: checkout.id, digest: checkout.digest }],
        hosted: {
            generation: (await f.directory()).generation,
            readOnly: [],
            maxOutputTokens: 64,
            delivery: "patch",
        },
    });
    const { lease } = await transaction(pool, async (client) => {
        const [{ actionId, runId, generation, authGeneration }] =
            await listActions(client, principal);
        return claimAction(client, principal, {
            operationId: id(),
            actionId,
            runId,
            generation,
            authGeneration,
        });
    });
    const payload = await withRunWorkspace(
        pool,
        principal,
        lease,
        [],
        async (dir) => {
            await writeFile(
                join(dir, "src/new.ts"),
                "export const saved = true;\n",
            );
        },
    );
    const op = id();
    const staged = await storeRunPatch(pool, principal, lease, op, payload);
    assert.deepEqual(
        await storeRunPatch(pool, principal, lease, op, payload),
        staged,
    );
    const validate = () =>
        transaction(pool, (client) =>
            validateGitRevision(
                client,
                actorId,
                lease.itemId,
                staged.id,
                paths,
                lease.runId,
            ),
        );
    const revision = await validate();
    assert.ok(revision.commit);
    assert.equal(revision.digest, staged.digest);
    assert.equal(
        await withCandidate(checkout, revision, async (_, sha) => sha),
        revision.commit,
    );
    await pool.query("update git_revisions set commit_sha=$2 where id=$1", [
        staged.id,
        "a".repeat(40),
    ]);
    await assert.rejects(validate(), { code: "GIT_INTEGRITY" });
    await pool.query("update git_revisions set commit_sha=$2 where id=$1", [
        staged.id,
        revision.commit,
    ]);

    const drafts: (typeof payload)[] = [];
    const keep = async (data: typeof payload) => {
        drafts.push(data);
    };
    await assert.rejects(
        withRunWorkspace(
            pool,
            principal,
            lease,
            [],
            async (dir) => {
                await writeFile(join(dir, "src/new.ts"), "inside");
                await writeFile(join(dir, "outside.ts"), "outside");
            },
            keep,
        ),
        { status: 422 },
    );
    assert.equal(drafts.length, 0);
    const execution = flow.path + "/execution";
    await assert.rejects(
        withRunWorkspace(
            pool,
            principal,
            lease,
            [],
            async (dir) => {
                await writeFile(join(dir, "src/new.ts"), "late draft\n");
                const run = executionOverview.parse(await a.read(execution))
                    .actions[0].runs[0];
                await a.write(
                    execution + "/runs/" + lease.runId + "/commands",
                    {
                        operationId: id(),
                        type: "takeback",
                        revision: run.revision,
                        reason: "人工接回",
                    },
                );
            },
            keep,
        ),
        { status: 409 },
    );
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].baseline, baseline);
    assert.equal(drafts[0].checkoutId, checkout.id);
    assert.match(drafts[0].patch, /^\+late draft$/m);
    await assert.rejects(
        storeRunPatch(pool, principal, lease, id(), drafts[0]),
        { status: 409 },
    );
    assert.deepEqual((await snapshot()).revisions, [revision]);
    assert.deepEqual(f.received, []);
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { gitOverview } from "../../shared/git.ts";
import { baseline as acceptanceBaseline } from "../support/delivery.ts";
import type { ItemDetail, Receipt } from "../../shared/items.ts";
import { resolveGitInput, validateGitRevision } from "../../src/git/service.ts";
import { transaction, Rejection } from "../../src/write.ts";
import { database } from "../support/database.ts";
import { rejected, threePeople } from "../support/identity.ts";

const op = () => crypto.randomUUID();
test("S07 · 从只读裸库冻结保存修复，越界不留部分差异，CI 不能跨提交", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "siddhi-git-test-"));
    const old = process.env.SIDDHI_GIT_REPOSITORIES;
    t.after(async () => {
        if (old === undefined) delete process.env.SIDDHI_GIT_REPOSITORIES;
        else process.env.SIDDHI_GIT_REPOSITORIES = old;
        await rm(root, { recursive: true, force: true });
    });
    const git = (...args: string[]) =>
        execFileSync(
            "git",
            [
                "-c",
                "user.name=fixture",
                "-c",
                "user.email=test@example.org",
                ...args,
            ],
            {
                cwd: root,
                encoding: "utf8",
                env: {
                    PATH: process.env.PATH,
                    HOME: root,
                    GIT_CONFIG_NOSYSTEM: "1",
                    GIT_CONFIG_GLOBAL: "/dev/null",
                },
            },
        ).trim();
    git("init", "-q", "-b", "main");
    await mkdir(join(root, "src"));
    const file = (name: string, value: string) =>
        writeFile(join(root, name), value + "\n");
    const commit = (message: string) => {
        git("add", "-A");
        git("commit", "-qm", message);
        return git("rev-parse", "HEAD");
    };
    await file("src/save.ts", "createAgain()");
    await file("src/private.ts", "keep()");
    const baseline = commit("response lost");
    git("tag", "-a", "v1", "-m", "baseline");
    git("switch", "-qc", "repair");
    await file("src/save.ts", "lookupReceipt()");
    const first = commit("AC1");
    await file("src/save.ts", "lookupReceiptAndPreserveDraft()");
    const second = commit("AC2");
    await rename(join(root, "src/private.ts"), join(root, "src/new.ts"));
    const illegal = commit("rename from forbidden path");
    const repository = join(root, "remote.git");
    git("clone", "-q", "--bare", ".", repository);
    process.env.SIDDHI_GIT_REPOSITORIES = JSON.stringify([repository]);
    const db = await database(t);
    const { a, b, c, scope, actorId } = await threePeople(t, db);
    const { id, revision } = await a.write<Receipt>("/items", {
        ...scope,
        title: "避免保存重试创建重复文档",
        operationId: op(),
    });
    const path = `/items/${id}/git`;
    const overview = async () => gitOverview.parse(await a.read(path));
    const input = {
        operationId: op(),
        repository,
        ref: "main",
        revision,
        paths: { allow: ["src/"], deny: ["src/private.ts"] },
    };
    const checkout = path + "/checkouts";
    await rejected(await c.send(path), 404, "NOT_FOUND");
    assert.equal((await b.post(checkout, input)).status, 404);
    assert.equal(
        (await a.post(checkout, { ...input, repository: root })).status,
        422,
    );
    assert.equal(
        (await a.post(checkout, { ...input, revision: revision + 1 })).status,
        409,
    );
    const { id: checkoutId } = await a.write(checkout, input);
    const duplicate = await a.write(checkout, { ...input, operationId: op() });
    const source = await transaction(db.pool, (client) =>
        resolveGitInput(client, actorId, id, checkoutId, true),
    );
    assert.equal(source.baseline, baseline);
    assert.equal(source.ref, "refs/heads/main");
    assert.equal(
        (await overview()).checkouts.find((row) => row.id === duplicate.id)
            ?.digest,
        source.digest,
    );
    const other = await a.write<Receipt>("/items", {
        ...scope,
        title: "另一事项",
        operationId: op(),
    });
    await rejected(
        await a.post(`/items/${other.id}/git/revisions`, {
            checkoutId,
            revision: other.revision,
            baseline,
            commit: first,
            operationId: op(),
        }),
        404,
        "NOT_FOUND",
    );
    assert.deepEqual(await a.write(checkout, input), { id: checkoutId });
    await rejected(
        await a.post(checkout, { ...input, ref: "repair" }),
        409,
        "IDEMPOTENCY_CONFLICT",
    );
    for (const ref of ["refs/tags/v1", "v1", baseline]) {
        await a.write(checkout, { ...input, operationId: op(), ref });
        const resolved = (await overview()).checkouts[0];
        assert.equal(resolved.baseline, baseline);
        assert.equal(
            resolved.ref,
            ref === baseline ? baseline : "refs/tags/v1",
        );
    }
    const submit = (changes: object) => ({
        operationId: op(),
        checkoutId,
        baseline,
        revision,
        ...changes,
    });
    const revisions = path + "/revisions";
    assert.equal(
        (await a.post(revisions, submit({ baseline: first, commit: second })))
            .status,
        409,
    );
    const patch = git("diff", baseline, first) + "\n";
    for (const changes of [
        { commit: illegal },
        { patch: git("diff", baseline, illegal) + "\n" },
        { patch: patch.replace("-createAgain()", "-different()") },
        {
            patch:
                patch +
                "diff --git a/root b/root\nnew file mode 100644\n--- /dev/null\n+++ b/root\n@@ -0,0 +1 @@\n+no\n",
        },
        {
            patch:
                patch +
                "diff --git a/src/private.ts b/src/private.ts\ndeleted file mode 100644\n--- a/src/private.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-keep()\n",
        },
    ])
        assert.equal((await a.post(revisions, submit(changes))).status, 422);
    assert.deepEqual((await overview()).revisions, []);
    const { id: revisionId } = await a.write(
        revisions,
        submit({ commit: first }),
    );
    await assert.rejects(
        transaction(db.pool, (client) =>
            validateGitRevision(client, actorId, id, revisionId, {
                allow: ["src/"],
                deny: ["src/save.ts"],
            }),
        ),
        Rejection,
    );
    const validated = await transaction(db.pool, (client) =>
        validateGitRevision(client, actorId, id, revisionId, input.paths),
    );
    assert.deepEqual(validated.files, [{ status: "M", path: "src/save.ts" }]);
    const ci = {
        operationId: op(),
        revisionId,
        commit: first,
        name: "AC1",
        externalId: "run-7",
        status: "passed",
        url: "https://ci.example.org/build/7",
    };
    await a.write(path + "/ci", ci);
    await a.write(path + "/requests", {
        operationId: op(),
        revisionId,
        commit: first,
        kind: "external",
        url: "https://git.example.org/team/doc/merge_requests/7",
    });
    const next = await a.write(revisions, submit({ commit: second }));
    const view = await overview();
    assert.equal(view.currentRevisionId, next.id);
    assert.equal(view.revisions[0].commit, second);
    assert.deepEqual(
        view.ci.map((x) => [x.revisionId, x.commit, x.source]),
        [[revisionId, first, "manual"]],
    );
    assert.equal(view.requests[0].revisionId, revisionId);
    assert.equal(view.requests[0].source, "manual");
    assert.equal(view.requests[0].headSha, null);
    assert.equal(
        (
            await a.post(path + "/ci", {
                ...ci,
                operationId: op(),
                revisionId: next.id,
            })
        ).status,
        409,
    );
    const replayPatch = submit({ patch: validated.patch });
    const manual = await a.write(revisions, replayPatch);
    const frozen = (await overview()).revisions[0];
    assert.equal(frozen.commit, null);
    assert.equal(frozen.id, manual.id);
    assert.equal(frozen.digest, validated.digest);
    assert.equal(
        (
            await a.post(path + "/ci", {
                ...ci,
                operationId: op(),
                revisionId: manual.id,
            })
        ).status,
        422,
    );
    assert.match(frozen.patch, /\+lookupReceipt\(\)/);
    const otherPath = `/items/${other.id}`;
    const otherInput = {
        ...input,
        operationId: op(),
        revision: other.revision,
    };
    const receipt = await a.write(otherPath + "/git/checkouts", otherInput);
    await a.write(otherPath + "/commands", {
        type: "cancel",
        operationId: op(),
        revision: other.revision,
    });
    assert.deepEqual(
        await a.write(otherPath + "/git/checkouts", otherInput),
        receipt,
    );
    await rejected(
        await a.post(otherPath + "/git/checkouts", {
            ...otherInput,
            operationId: op(),
        }),
        404,
        "NOT_FOUND",
    );
    await rm(repository, { recursive: true });
    assert.deepEqual(await a.write(revisions, replayPatch), manual);
    const itemPath = `/items/${id}`;
    await a.write(itemPath + "/commands", {
        type: "submit",
        body: "保存修复已交付补丁",
        revision,
        operationId: op(),
    });
    const pending = await a.read<ItemDetail>(itemPath);
    await a.write(itemPath + "/commands", {
        type: "accept",
        baseline: acceptanceBaseline(pending),
        revision: pending.revision,
        operationId: op(),
    });
    assert.deepEqual(await a.write(revisions, replayPatch), manual);
    await rejected(
        await a.post(revisions, { ...replayPatch, patch: "changed" }),
        409,
        "IDEMPOTENCY_CONFLICT",
    );
    await rejected(
        await a.post(path + "/ci", { ...ci, operationId: op() }),
        404,
        "NOT_FOUND",
    );
    await rejected(await c.post(revisions, replayPatch), 404, "NOT_FOUND");
    const closed = await overview();
    assert.equal(closed.canWrite, false);
    assert.equal(closed.currentRevisionId, manual.id);
    assert.deepEqual(closed.ci, view.ci);
    const download = `${revisions}/${manual.id}/patch`;
    await rejected(await c.send(download), 404, "NOT_FOUND");
    assert.equal(await (await b.send(download)).text(), frozen.patch);
});

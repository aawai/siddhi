import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import type { PoolClient } from "pg";
import {
    executionOverview,
    nodeRegistration,
    type Capability,
    type ActionPlan,
} from "../../shared/execution.ts";
import { gitOverview, gitRevision } from "../../shared/git.ts";
import { gitReferences } from "../../shared/git-reference.ts";
import { itemDetail } from "../../shared/items.ts";
import {
    executionTransaction,
    authenticateExecutor,
    claimAction,
    listActions,
    sendEvent,
    type ExecutionPrincipal,
} from "../../src/execution/service.ts";
import { storeRunPatch } from "../../src/git/run-patch.ts";
import { database } from "../support/database.ts";
import { threePeople, rejected } from "../support/identity.ts";
import { selection, firstDraft, baseline } from "../support/delivery.ts";
import { softwareFixture } from "../support/git.ts";

const id = () => crypto.randomUUID();
test("S07/S08 · 采纳固定被核对的 Git 版本；同补丁退回不能换 ID 重交，只变更代码可交付", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "siddhi-adopt-"));
    const old = process.env.SIDDHI_GIT_REPOSITORIES;
    t.after(async () => {
        if (old === undefined) delete process.env.SIDDHI_GIT_REPOSITORIES;
        else process.env.SIDDHI_GIT_REPOSITORIES = old;
        await rm(root, { recursive: true, force: true });
    });
    const sample = await softwareFixture(root, true);
    process.env.SIDDHI_GIT_REPOSITORIES = JSON.stringify([sample.remote]);
    const db = await database(t);
    const people = await threePeople(t, db);
    const { a, b, c, projectId, workspaceId, executorId } = people;
    const flow = await selection(people, "修复保存响应丢失");
    await flow.send(b, {
        type: "answer",
        questionId: flow.questionId,
        body: "先查回执",
    });
    await flow.send(a, flow.decision());
    const draft = await flow.send(a, {
        ...flow.proposal(),
        scope: "修改 src/save.ts 和说明",
        exclusions: "不改测试",
    });
    const agreementId = draft.agreements.at(-1)!.id;
    await flow.send(a, { type: "requestConfirmation", agreementId });
    await flow.send(a, { type: "activate", agreementId });
    const item = await flow.send(a, { type: "assign", assigneeId: executorId });
    const paths = { allow: ["src/save.ts"], deny: ["test/"] };
    const git = flow.path + "/git";
    const { id: checkoutId } = await a.write(git + "/checkouts", {
        operationId: id(),
        revision: item.revision,
        repository: sample.remote,
        ref: "main",
        paths,
    });
    const view = gitOverview.parse(await a.read(git));
    const checkout = view.checkouts[0];
    const commit = execFileSync("git", ["rev-parse", "repair"], {
        cwd: sample.source,
        encoding: "utf8",
        env: { HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
    const full = execFileSync(
        "git",
        ["diff", "main", "repair", "--", "src/save.ts"],
        {
            cwd: sample.source,
            encoding: "utf8",
            env: {
                HOME: root,
                PATH: process.env.PATH,
                GIT_CONFIG_NOSYSTEM: "1",
            },
        },
    );
    const partial = full
        .replace(/^\+.*state:\s*"conflict".*\n/m, "")
        .replace(
            /(@@ -\d+,\d+ \+\d+,)(\d+)/,
            (_, pre: string, n: string) => pre + (Number(n) - 1),
        );
    const base = {
        revision: item.revision,
        checkoutId,
        baseline: sample.baseline,
    };
    const revisions = git + "/revisions";
    const draftPatch = () =>
        a.write(revisions, { ...base, operationId: id(), patch: partial });
    const { id: first } = await draftPatch();
    const { id: repair } = await a.write(revisions, {
        ...base,
        operationId: id(),
        commit,
    });
    const { id: copy } = await draftPatch();
    const refs = gitReferences.parse(await b.read(revisions));
    assert.equal(refs[0].id, copy);
    assert.notEqual(copy, first);
    await rejected(await c.send(revisions), 404, "NOT_FOUND");
    const fixed = (id: string) => revisions + "/" + id;
    await rejected(await c.send(fixed(first)), 404, "NOT_FOUND");
    const saved = gitRevision.parse(await b.read(fixed(first)));
    assert.equal(saved.digest, refs.find((r) => r.id === first)!.digest);
    assert.deepEqual(saved.files, [{ path: "src/save.ts", status: "M" }]);
    assert.doesNotMatch(saved.patch, /state:\s*"conflict"/);
    assert.match(
        gitRevision.parse(await b.read(fixed(repair))).patch,
        /state:\s*"conflict"/,
    );
    const content = flow.candidate(firstDraft);
    await rejected(
        await flow.post(b, { ...content, gitRevisionId: id() }),
        404,
        "NOT_FOUND",
    );
    const v1 = await flow.send(b, { ...content, gitRevisionId: first });
    const round = await flow.checkAndSend();
    const returned = await flow.send(a, {
        type: "return",
        baseline: baseline(round),
        reason: "AC2 必须保留新编辑",
    });
    await rejected(
        await flow.post(b, { ...content, gitRevisionId: copy }),
        422,
        "INVALID_TRANSITION",
    );
    const ref = { key: "git.patch", version: 1 };
    const limits = {
        budgetMicros: 0,
        maxCalls: 0,
        maxSeconds: 120,
        maxParallel: 1,
        retries: 0,
    };
    const capability: Capability = {
        ...ref,
        name: "保存修复",
        inputs: ["git"],
        outputs: ["patch"],
        permissions: ["read", "git", "submit"],
        prerequisites: [],
        executors: ["node"],
        estimateMicros: 0,
        limits,
        interruptible: true,
        reversible: false,
        checkpoint: "none",
        unit: "file",
        dependencies: [],
        verification: "另行验证 AC1 至 AC3",
        preview: "diff",
        metering: "free",
        lookup: "byOperation",
    };
    const directory = "/workspaces/" + workspaceId + "/execution";
    await a.write(directory + "/capabilities", {
        operationId: id(),
        capability,
    });
    const node = nodeRegistration.parse(
        await a.write(directory + "/nodes", {
            operationId: id(),
            name: "修复机",
            kind: "node",
            projectId,
            capabilities: [ref],
            expiresAt: new Date(Date.now() + 3600000).toISOString(),
        }),
    );
    const plan: ActionPlan = {
        operationId: id(),
        revision: returned.revision,
        agreementId,
        title: "修正冲突",
        task: "修复 AC2",
        stop: "交补丁后停止",
        paths,
        capability: ref,
        executor: "node",
        nodeId: node.id,
        mode: 0,
        control: "manual",
        shadow: false,
        model: null,
        dependsOn: [],
        limits,
        materials: [{ type: "git", id: checkoutId, digest: checkout.digest }],
    };
    const path = flow.path + "/execution";
    await a.write(path + "/actions", plan);
    const as = <T>(
        f: (client: PoolClient, p: ExecutionPrincipal) => Promise<T>,
    ) =>
        executionTransaction(db.pool, async (client) =>
            f(client, await authenticateExecutor(client, node.token!)),
        );
    const [{ actionId, runId, generation, authGeneration }] =
        await as(listActions);
    const { lease } = await as((client, p) =>
        claimAction(client, p, {
            actionId,
            runId,
            generation,
            authGeneration,
            operationId: id(),
        }),
    );
    const event = {
        ...lease,
        ...content,
        sequence: 1,
        eventId: id(),
        attachmentIds: [],
    };
    await assert.rejects(
        as((client, p) => sendEvent(client, p, event)),
        { status: 422 },
    );
    await as((client, p) =>
        sendEvent(client, p, {
            ...event,
            eventId: id(),
            gitRevisionId: repair,
        }),
    );
    const history = executionOverview.parse(await b.read(path));
    const actual = refs.find((r) => r.id === repair)!;
    assert.equal(actual.commit, commit);
    assert.deepEqual(
        history.actions[0].runs[0].events.find((e) => e.kind === "submit")?.git,
        actual,
    );
    await b.write(path + "/runs/" + runId + "/adopt", {
        operationId: id(),
        revision: returned.revision,
    });
    const final = itemDetail.parse(await flow.read());
    const v2 = final.candidates.at(-1)!;
    assert.deepEqual(v2.git, actual);
    assert.equal(v2.body, v1.candidates[0].body);
    assert.equal(final.candidates[0].git?.id, first);
    assert.equal(final.candidates[0].status, "returned");
    assert.notEqual(v2.digest, final.candidates[0].digest);
    assert.equal(final.acceptedId, null);

    // The same commit, staged by another run, is not the manual revision.
    await a.write(path + "/actions", {
        ...plan,
        operationId: id(),
        revision: final.revision,
    });
    const [next] = await as(listActions);
    const { lease: nextLease } = await as((client, p) =>
        claimAction(client, p, {
            actionId: next.actionId,
            runId: next.runId,
            generation: next.generation,
            authGeneration: next.authGeneration,
            operationId: id(),
        }),
    );
    const staged = await storeRunPatch(
        db.pool,
        await as(async (_, p) => p),
        nextLease,
        id(),
        { checkoutId, baseline: sample.baseline, commit },
    );
    const submission = {
        ...content,
        body: "补充说明：已核对保存结果",
        gitRevisionId: staged.id,
        attachmentIds: [],
    };
    await as((client, p) =>
        sendEvent(client, p, {
            ...nextLease,
            ...submission,
            implementations: [],
            sequence: 1,
            eventId: id(),
        }),
    );
    assert.deepEqual(gitReferences.parse(await b.read(revisions)), refs);
    await rejected(await b.send(fixed(staged.id)), 404, "NOT_FOUND");
    await rejected(
        await b.post(flow.path + "/commands", {
            ...submission,
            revision: final.revision,
            operationId: id(),
        }),
        404,
        "NOT_FOUND",
    );
    const adoption = path + "/runs/" + next.runId + "/adopt";
    await rejected(
        await b.post(adoption, { operationId: id(), revision: final.revision }),
        422,
        "INVALID_TRANSITION",
    );
    await b.write(adoption, {
        operationId: id(),
        revision: final.revision,
        implementations: content.implementations,
    });
    const adopted = itemDetail.parse(await flow.read());
    assert.equal(adopted.candidates.at(-1)!.git?.id, staged.id);
    assert.deepEqual(
        adopted.candidates.at(-1)!.implementations,
        content.implementations,
    );
    assert.equal(adopted.candidates.at(-2)!.git?.id, repair);
    const available = gitReferences.parse(await b.read(revisions));
    assert.equal(
        gitRevision.parse(await b.read(fixed(staged.id))).id,
        staged.id,
    );
    await db.pool.query(
        "update git_revisions set patch = patch || 'tampered' where id = $1",
        [first],
    );
    await rejected(await b.send(fixed(first)), 409, "GIT_INTEGRITY");
    assert.deepEqual(
        available.find((r) => r.id === staged.id),
        {
            ...actual,
            id: staged.id,
        },
    );
    await b.write(flow.path + "/commands", {
        ...submission,
        body: "人工补充冲突处理说明",
        revision: adopted.revision,
        operationId: id(),
    });
    assert.equal((await flow.read()).candidates.at(-1)!.git?.id, staged.id);
});

import assert from "node:assert/strict";
import { randomUUID as id } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { delegationSettings } from "../../shared/delegation.ts";
import { executionOverview, type ActionPlan } from "../../shared/execution.ts";
import { gitOverview } from "../../shared/git.ts";
import { delegationReview, softwareCapability } from "../../shared/hosted.ts";
import {
    claimAction,
    listActions,
    sendEvent,
} from "../../src/execution/service.ts";
import { storeRunPatch, withRunWorkspace } from "../../src/git/run-patch.ts";
import { evaluateCandidate } from "../../src/hosted/criteria.ts";
import { correct } from "../../src/hosted/advance.ts";
import { fingerprint, transaction } from "../../src/write.ts";
import { approvalList } from "../../shared/approvals.ts";
import { softwareFixture } from "../support/git.ts";
import { modelFixture } from "../support/models.ts";

test("S11 · 影子与主行动共用基线但不能提权、写版本、占用范围或充当前置", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "delegation-"));
    const old = process.env.SIDDHI_GIT_REPOSITORIES;
    t.after(async () => {
        if (old === undefined) delete process.env.SIDDHI_GIT_REPOSITORIES;
        else process.env.SIDDHI_GIT_REPOSITORIES = old;
        await rm(root, { recursive: true, force: true });
    });
    const { remote } = await softwareFixture(root);
    process.env.SIDDHI_GIT_REPOSITORIES = JSON.stringify([remote]);
    const f = await modelFixture(t);
    const {
        a,
        space,
        db: { pool },
        flow,
    } = f;
    const policy = async (path: string) =>
        delegationSettings.parse(await a.read(path + "/delegation"));
    for (const path of [space, "/projects/" + f.projectId])
        await a.write(path + "/delegation", {
            operationId: id(),
            token: (await policy(path)).token,
            ceiling: 4,
            defaultMode: path === space ? undefined : 1,
        });
    const git = flow.path + "/git";
    const snapshot = async () => gitOverview.parse(await a.read(git));
    const paths = { allow: ["src/save.ts"], deny: [] };
    await a.write(git + "/checkouts", {
        operationId: id(),
        revision: f.plan.revision,
        repository: remote,
        ref: "main",
        paths,
    });
    const [checkout] = (await snapshot()).checkouts;
    await a.write(space + "/execution/capabilities", {
        operationId: id(),
        capability: softwareCapability,
    });
    const { key, version } = softwareCapability;
    const plan: ActionPlan = {
        ...f.plan,
        mode: 2,
        modeToken: (await policy(flow.path)).token,
        capability: { key, version },
        paths,
        materials: [{ type: "git", id: checkout.id, digest: checkout.digest }],
        hosted: {
            generation: (await f.directory()).generation,
            readOnly: [],
            maxOutputTokens: 128,
            delivery: "patch",
        },
    };
    const attempt = (change: Partial<ActionPlan>) =>
        f.enqueue({ ...plan, operationId: id(), ...change });
    for (const input of [
        { mode: 0 },
        { mode: 1, shadow: true },
        { mode: 3, shadow: true },
        {
            shadow: true,
            hosted: { ...plan.hosted!, delivery: "pull_request" as const },
        },
        { mode: 4, paths: { allow: ["src/"], deny: [] } },
        { mode: 2, limits: { ...plan.limits, retries: 1 } },
    ])
        await assert.rejects(attempt(input), { status: 422 });
    const { principal, action } = await attempt({ shadow: true });
    const claim = async (p: typeof principal) =>
        transaction(pool, async (c) => {
            const [{ actionId, runId, generation, authGeneration }] =
                await listActions(c, p);
            return (
                await claimAction(c, p, {
                    operationId: id(),
                    actionId,
                    runId,
                    generation,
                    authGeneration,
                })
            ).lease;
        });
    const shadow = await claim(principal);
    const primary = await attempt({
        shadow: false,
        mode: 3,
        limits: { ...plan.limits, retries: 1 },
    });
    const live = await claim(primary.principal);
    await assert.rejects(attempt({ shadow: false }), { status: 422 });
    await assert.rejects(attempt({ dependsOn: [action.id] }), { status: 422 });
    const change = (value: string) => (dir: string) =>
        writeFile(join(dir, "src/save.ts"), value);
    const p = await withRunWorkspace(
        pool,
        principal,
        shadow,
        [],
        change("export const draft = true;\n"),
    );
    await assert.rejects(storeRunPatch(pool, principal, shadow, id(), p), {
        status: 422,
    });
    await assert.rejects(
        transaction(pool, (c) =>
            sendEvent(c, principal, {
                ...shadow,
                type: "submit",
                body: "声称有差异",
                eventId: id(),
                sequence: 1,
                attachmentIds: [],
                implementations: [],
            }),
        ),
        { status: 422 },
    );
    const proposal = await withRunWorkspace(
        pool,
        primary.principal,
        live,
        [],
        change("export const draft = false;\n"),
    );
    const staged = await storeRunPatch(
        pool,
        primary.principal,
        live,
        id(),
        proposal,
    );
    const final = await snapshot();
    assert.deepEqual(
        final.revisions.map((r) => r.id),
        [staged.id],
    );
    // Even valid run-owned Git evidence is not permission to request a push.
    const approvals = flow.path + "/approvals";
    for (const action of ["push", "pull_request"] as const) {
        const parameters = {
            action,
            revisionId: staged.id,
            commit: final.revisions[0].commit,
            ref: "repair",
            ...(action === "pull_request"
                ? { base: "main", title: "修复保存" }
                : {}),
        };
        const denied = await a.post(approvals, {
            operationId: id(),
            parameters,
            bounds: {
                ...live,
                action,
                target: remote,
                version: checkout.digest,
                params: fingerprint(parameters),
                maxMicros: 0,
                expiresAt: new Date(Date.now() + 60000).toISOString(),
            },
        });
        assert.equal(denied.status, 422);
        assert.match(await denied.text(), /仅可交付补丁/);
    }
    assert.deepEqual(approvalList.parse(await a.read(approvals)).approvals, []);
    const rule = {
        conditionId: id(),
        conditionRevision: 1,
        path: "src/save.ts",
        includes: ["draft = true"],
        excludes: ["false"],
    };
    const checks = await evaluateCandidate(checkout, final.revisions[0], [
        rule,
        {
            ...rule,
            conditionId: id(),
            includes: ["draft = false"],
            excludes: ["true"],
        },
    ]);
    assert.deepEqual(
        checks.map((c) => c.failed),
        [["缺少必含片段 1", "仍有禁止片段 1"], []],
    );
    const view = executionOverview.parse(
        await a.read(flow.path + "/execution"),
    );
    assert.deepEqual(
        view.actions.map((v) => v.state),
        ["active", "active"],
    );
    // Exercise automatic correction against a real claimed hosted lease. The
    // manual retry command rejects hosted jobs independently of this budget.
    const correctAttempt = (lease: typeof live) =>
        transaction(pool, (client) =>
            correct(
                client,
                primary.principal,
                lease,
                "自检未通过：开关默认值错误",
            ),
        );
    const second = await correctAttempt(live);
    assert.equal(second.generation, 2);
    await assert.rejects(correctAttempt(second), {
        status: 422,
        message: "已达到重试上限",
    });
    const attempts = executionOverview
        .parse(await a.read(flow.path + "/execution"))
        .actions.find((row) => row.id === live.actionId)!.runs;
    assert.deepEqual(
        attempts.map((r) => r.generation),
        [2, 1],
    );
    const item = await flow.read();
    const params = {
        mode: 4,
        paths,
        hosted: plan.hosted!,
        agreementId: item.agreementId!,
    };
    const agreement = item.agreements.at(-1)!;
    assert.ok("problem" in delegationReview(item, params));
    agreement.snapshot.assigneeId = item.assigneeId = item.ownerId;
    for (const c of agreement.conditions)
        c.match = {
            path: rule.path,
            includes: rule.includes,
            excludes: rule.excludes,
        };
    assert.ok("problem" in delegationReview(item, params));
    params.hosted.bindings = [
        {
            decisionId: agreement.snapshot.decisionIds[0],
            conditionId: agreement.conditions[0].id,
        },
    ];
    assert.ok("checks" in delegationReview(item, params));
    for (const allow of [
        ["src/a", "src/a | b"],
        ["src/a", "src/a |"],
        [" src/a"],
    ]) {
        const refusal = delegationReview(item, {
            ...params,
            paths: { allow, deny: [] },
        });
        assert.ok("problem" in refusal && refusal.problem.includes("分隔符"));
    }
    const largePaths = Array.from({ length: 50 }, (_, i) =>
        String(i).padStart(160, "x"),
    );
    assert.deepEqual(
        delegationReview(item, {
            ...params,
            paths: { allow: largePaths, deny: [] },
        }),
        { problem: "文件名与必要说明超出工作清单上限，请拆分委托。" },
    );
    agreement.snapshot.verifierId = f.executorId;
    assert.ok("problem" in delegationReview(item, params));
    delete agreement.snapshot.verifierId;
    agreement.snapshot.endpoint = "publish";
    assert.ok("problem" in delegationReview(item, params));
});

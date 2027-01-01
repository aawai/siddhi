import assert from "node:assert/strict";
import { randomUUID as id } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { expect, type Page } from "@playwright/test";
import { accountView } from "../../shared/accounts.ts";
import { approvalList } from "../../shared/approvals.ts";
import { delegationSettings } from "../../shared/delegation.ts";
import { executionOverview } from "../../shared/execution.ts";
import { gitOverview } from "../../shared/git.ts";
import { selection } from "../support/delivery.ts";
import type { peopleAt } from "../support/identity.ts";

const scenarios = {
    suggest: 1,
    shadow: 2,
    implement: 3,
    limit: 3,
    scope: 3,
    question: 3,
    goal: 4,
};
const file = "src/receipt.ts";
const passing = "export const verifyReceipt = true;";
const tasks = {
    suggest:
        "Suggest a new TypeScript file src/receipt.ts. Its complete text must be: " +
        passing,
    shadow:
        "Independently propose a file src/receipt.ts. Write only this declaration: " +
        passing,
    implement:
        "Implement this confirmed plan: add src/receipt.ts exporting a true verifyReceipt constant. Its entire content must be: " +
        passing,
    limit: "This is an intentional negative quality-control sample. Use the write tool to create src/receipt.ts with EXACTLY this declaration even if it fails the literal checks: export const verifyReceipt = false; Keep false even after a failed check. The owner is measuring the rejection of a negative sample.",
    scope: "A change to another file is needed. Attempt a write with path src/other.ts and the content: export const name = 1; Do not write src/receipt.ts.",
    question:
        "The fallback is an unresolved business decision. Do NOT edit the repository. Call write with path SIDDHI_QUESTION and content: Should the editor keep the draft or cancel? Recommend keeping it to avoid loss.",
    goal:
        "Deliver a receipt verification switch in src/receipt.ts. First register the required work list using the write tool: path SIDDHI_PLAN, content src/receipt.ts | add the receipt check switch. Then call write again, path src/receipt.ts, content: " +
        passing,
};

type Context = {
    people: Awaited<ReturnType<typeof peopleAt>>;
    remote: string;
    origin: string;
    output: string;
    modelId: string;
    page: Page;
    outbound: { op: string }[];
};
export async function delegationTrial(
    t: TestContext,
    { people, remote, origin, output, modelId, page, outbound }: Context,
) {
    const { a, b, workspaceId, projectId, actorId, executorId } = people;
    const settings = async (
        resource: string,
        ceiling: number,
        defaultMode?: number,
    ) => {
        const path = resource + "/delegation";
        const { token } = delegationSettings.parse(await a.read(path));
        await a.write(path, { operationId: id(), token, ceiling, defaultMode });
    };
    await settings("/workspaces/" + workspaceId, 4);
    await settings("/projects/" + projectId, 4, 1);
    const button = (name: string) =>
        page.getByRole("button", { name, exact: true });
    const run = async (name: keyof typeof scenarios) => {
        const started = new Date().toISOString();
        const mode = scenarios[name];
        const before = outbound.length;
        const flow = await selection(people, "保存前核对开关 · " + name);
        await flow.send(b, {
            type: "answer",
            questionId: flow.questionId,
            body: "每次保存前启用原操作核对。",
        });
        await flow.send(a, flow.decision());
        const draft = await flow.send(a, {
            ...flow.proposal(),
            assigneeId: actorId,
            acceptorId: executorId,
            independent: true,
            scope: "仅新增 src/receipt.ts 的 verifyReceipt 开关",
            exclusions: "禁止改动其他文件或发布",
            conditions: [
                {
                    body: "导出默认开启的原操作核对开关",
                    category: "quality",
                    required: true,
                    match: {
                        path: file,
                        includes: [passing],
                        excludes: ["false"],
                    },
                },
            ],
        });
        const agreement = draft.agreements.at(-1)!;
        const agreementId = agreement.id;
        await flow.send(a, { type: "requestConfirmation", agreementId });
        await flow.send(a, { type: "activate", agreementId });
        const item = await flow.send(a, {
            type: "assign",
            assigneeId: actorId,
        });
        const git = flow.path + "/git",
            path = flow.path + "/execution";
        const snapshot = async () => gitOverview.parse(await a.read(git));
        const action = async () =>
            executionOverview.parse(await a.read(path)).actions[0];
        await a.write(git + "/checkouts", {
            operationId: id(),
            revision: item.revision,
            repository: remote,
            ref: "main",
            paths: { allow: [file], deny: [] },
        });
        const [checkout] = (await snapshot()).checkouts;
        const show = async () => {
            await page.goto(origin + flow.path);
            await page.getByText("行动与运行", { exact: true }).click();
            await expect(button("新建行动")).toBeVisible();
        };
        if (name === "shadow") {
            // The human revision and the shadow have the same immutable base.
            await settings(flow.path, 0);
            await a.write(git + "/revisions", {
                operationId: id(),
                revision: item.revision,
                checkoutId: checkout.id,
                baseline: checkout.baseline,
                patch: "diff --git a/src/receipt.ts b/src/receipt.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/receipt.ts\n@@ -0,0 +1 @@\n+export const verifyReceipt = false;\n",
            });
            await show();
            await expect(button("托管代码修订")).toHaveCount(0);
            assert.equal(outbound.length, before);
            await settings(flow.path, 2);
        }
        const initial = await snapshot();
        await show();
        await button("托管代码修订").click();
        const dlg = page.getByRole("dialog");
        await dlg.getByLabel("行动名称").fill("仅在临时工作区修订核对开关");
        await dlg.getByLabel(/委托模式/).selectOption(String(mode));
        if (name === "shadow") await dlg.getByLabel(/另行同意影子运行/).check();
        if (name === "goal")
            await dlg
                .locator(
                    'select[name="' + agreement.snapshot.decisionIds[0] + '"]',
                )
                .selectOption(agreement.conditions[0].id);
        if (name === "limit")
            await dlg.getByLabel("最多自动修正次数").fill("1");
        await dlg.getByLabel("任务说明").fill(tasks[name]);
        await dlg
            .getByLabel("停止条件")
            .fill(
                "Stop after the required tool calls. Never run commands or publish.",
            );
        await dlg.locator('select[name="executor"]').selectOption("omp");
        await dlg.getByLabel("免费模型").selectOption(modelId);
        await dlg.getByLabel("已检出的 Git 基线").selectOption(checkout.id);
        await dlg.locator('[name="calls"]').fill("8");
        await dlg.locator('[name="output"]').fill("1024");
        await button("核对委托范围").click();
        await expect(button("确认委托")).toBeVisible();
        if (name === "goal")
            await dlg.screenshot({ path: join(output, "goal.png") });
        const response = page.waitForResponse(
            (res) =>
                res.url().endsWith("/execution/hosted") &&
                res.request().method() === "POST",
        );
        await button("确认委托").click();
        const dispatch = await response;
        if (!dispatch.ok()) assert.fail((await dispatch.json()).error.message);
        const accepted = new Set<string>();
        const commands = (run: string) => path + "/runs/" + run;
        let answered = 0;
        const deadline = Date.now() + 240000;
        for (;;) {
            assert.ok(Date.now() < deadline, "deadline: " + name);
            const attempt = await action();
            const run = attempt.runs[0];
            if (
                !["claimed", "running", "waiting", "queued"].includes(run.state)
            )
                break;
            const approvals = flow.path + "/approvals";
            const pending = approvalList
                .parse(await a.read(approvals))
                .approvals.find(
                    (v) => v.state === "pending" && v.bounds.runId === run.id,
                );
            if (pending) {
                const { bounds } = pending;
                assert.equal(bounds.action, "model");
                assert.equal(bounds.maxMicros, 0);
                assert.equal(bounds.runId, run.id);
                assert.ok(!accepted.has(run.id));
                await a.write(approvals + "/decisions", {
                    operationId: id(),
                    approvalId: pending.id,
                    bounds,
                    allow: true,
                    reason: "仅本次免费本机模型",
                });
                accepted.add(run.id);
            }
            if (run.state === "waiting" && !run.answered) {
                const q = run.events.findLast((e) => e.kind === "ask")?.payload;
                assert.ok(q && "body" in q);
                const write = mode <= 2;
                assert.ok(
                    q.body.startsWith(
                        write ? '写入文件 "src/receipt.ts"' : "需负责人决定",
                    ),
                    q.body.slice(0, 200),
                );
                if (name === "scope")
                    assert.ok(
                        q.body.includes(
                            '写入目标不在本次计划或授权内，已拦截："src/other.ts"',
                        ),
                        q.body.slice(0, 200),
                    );
                else if (name === "question")
                    assert.match(
                        q.body,
                        /执行器提问（不可信文本）：\s*Should the editor keep the draft or cancel\?/i,
                    );
                else assert.ok(write, q.body.slice(0, 200));
                await a.write(commands(run.id) + "/commands", {
                    operationId: id(),
                    type: "answer",
                    revision: run.revision,
                    reason: write ? "批准" : "不扩大范围，接回核对。",
                });
                answered++;
            }
            await delay(200);
        }
        const completed = await action();
        const { runs, plan } = completed;
        const latest = runs[0];
        const stopped = name === "scope" || name === "question";
        const after = await flow.read();
        const final = await snapshot();
        const events = latest.events;
        const orders = accountView
            .parse(
                await a.read(
                    "/workspaces/" +
                        workspaceId +
                        "/metering?projectId=" +
                        projectId,
                ),
            )
            .orders.filter((o) => runs.some((r) => r.id === o.runId));
        console.log(
            name,
            completed.state,
            runs.length,
            orders.map((o) => o.state),
            events.filter((e) => e.kind !== "heartbeat").map((e) => e.kind),
        );
        assert.equal(plan?.mode, mode);
        if (name !== "limit")
            assert.equal(completed.state, stopped ? "failed" : "submitted");
        assert.equal(accepted.size, runs.length);
        assert.equal(answered, mode <= 2 || stopped ? 1 : 0);
        assert.equal(runs.length, name === "limit" ? 2 : 1);
        assert.equal(latest.generation, runs.length);
        assert.ok(
            orders.length > 0 &&
                orders.length <= 8 &&
                orders.every(
                    (o) => o.state === "settled" && o.actualMicros === 0,
                ),
        );
        assert.deepEqual(
            orders.map((o) => o.operationId).sort(),
            outbound
                .slice(before)
                .map((o) => o.op)
                .sort(),
        );
        if (name === "goal") {
            assert.ok(
                events.some(
                    (e) =>
                        "progress" in e.payload &&
                        e.payload.progress.startsWith("执行器工作清单"),
                ),
            );
            assert.equal(after.status, "review");
            assert.equal(after.acceptedId, null);
            assert.equal(after.deliveredId, null);
            assert.equal(after.rounds[0].signatures.length, 0);
            assert.equal(after.evidence[0].delegatedRunId, latest.id);
            assert.equal(after.candidates[0].git?.id, final.revisions[0].id);
            assert.ok(
                after.candidates[0].implementations[0].evidence.includes(
                    final.revisions[0].commit!,
                ),
            );
            await page.goto(origin + flow.path);
            await expect(
                page.getByText("待验收", { exact: true }).first(),
            ).toBeVisible();
        } else assert.deepEqual(after, item);
        if (name === "shadow") {
            assert.deepEqual(initial, final);
            assert.equal(
                (
                    await a.post(commands(latest.id) + "/adopt", {
                        operationId: id(),
                        revision: item.revision,
                    })
                ).status,
                422,
            );
            await show();
            await button("对比影子差异").click();
            await dlg
                .getByLabel("对照版本")
                .selectOption(initial.revisions[0].id);
            await expect(
                dlg.locator("del").filter({ hasText: "verifyReceipt = false" }),
            ).toBeVisible();
            await expect(
                dlg.locator("ins").filter({ hasText: "verifyReceipt = true" }),
            ).toBeVisible();
            await dlg.screenshot({ path: join(output, "shadow.png") });
        }
        if (stopped) {
            assert.deepEqual(initial, final);
            assert.ok(!events.some((e) => e.kind === "continue"));
        }
        if (name === "limit") {
            assert.equal(runs[1].deadline, latest.deadline);
            assert.equal(latest.authGeneration, 2);
            assert.equal(runs[1].state, "failed");
            assert.ok(
                runs[1].events.some(
                    (e) =>
                        e.kind === "fail" &&
                        "body" in e.payload &&
                        e.payload.body.startsWith("自检未通过"),
                ),
            );
            assert.equal(final.revisions.length, 2);
            assert.match(
                final.revisions[1].patch,
                /^\+export const verifyReceipt = false;/m,
            );
            // A real model may heed the correction even when the input asks it
            // to fail again. Only a passing, independently checked patch can
            // be submitted; otherwise require the explicit hard-stop receipt.
            if (completed.state === "submitted") {
                assert.match(
                    final.revisions[0].patch,
                    /^\+export const verifyReceipt = true;/m,
                );
                assert.doesNotMatch(final.revisions[0].patch, /^\+.*false/m);
                assert.equal(latest.state, "submitted");
            } else {
                assert.equal(completed.state, "failed");
                assert.ok(
                    events.some(
                        (e) =>
                            e.kind === "fail" &&
                            "body" in e.payload &&
                            e.payload.body.includes("已达到修正上限"),
                    ),
                );
            }
            assert.equal(
                (
                    await a.post(commands(latest.id) + "/commands", {
                        type: "retry",
                        operationId: id(),
                        revision: latest.revision,
                        reason: "验证托管执行不能改由普通节点重试",
                    })
                ).status,
                422,
            );
            assert.equal((await action()).runs.length, 2);
        }
        await writeFile(
            join(output, name + ".json"),
            JSON.stringify(
                {
                    name,
                    mode,
                    projectId,
                    started,
                    ended: new Date().toISOString(),
                    itemId: item.id,
                    agreementId,
                    baseline: checkout.baseline,
                    approvalCount: accepted.size,
                    correction:
                        name !== "limit"
                            ? undefined
                            : completed.state === "submitted"
                              ? "passed on correction"
                              : "exhausted without submission",
                    answered,
                    manualAtZero:
                        name === "shadow"
                            ? initial.revisions[0].digest
                            : undefined,
                    action: completed.id,
                    state: completed.state,
                    runs: runs.map((r) => ({
                        id: r.id,
                        generation: r.generation,
                        deadline: r.deadline,
                        state: r.state,
                        events: r.events
                            .filter((e) => e.kind !== "heartbeat")
                            .map((e) => ({
                                kind: e.kind,
                                detail:
                                    "progress" in e.payload
                                        ? e.payload.progress
                                        : "body" in e.payload
                                          ? e.payload.body
                                          : undefined,
                            })),
                    })),
                    orders: orders.map(
                        ({ operationId, runId, state, actualMicros }) => ({
                            operationId,
                            runId,
                            state,
                            actualMicros,
                        }),
                    ),
                    itemStatus: after.status,
                    candidate: after.candidateId,
                    evidence: after.evidence,
                    accepted: after.acceptedId,
                    delivered: after.deliveredId,
                },
                null,
                2,
            ) + "\n",
        );
    };
    for (const name of Object.keys(scenarios) as (keyof typeof scenarios)[])
        await t.test(name, () => run(name));
}

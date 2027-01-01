import { setTimeout as delay } from "node:timers/promises";
import type { PoolClient } from "pg";
import type { DatabaseTarget } from "../database/target.ts";
import { modelGate } from "../models/gate.ts";
import { correct, sendForReview } from "./advance.ts";
import { evaluateCandidate } from "./criteria.ts";
import { requireDependencies } from "../graph/edges.ts";
import { preflight } from "./preflight.ts";
import type { ApprovalRequest } from "../../shared/approvals.ts";
import { runEvent, type Lease, type RunEvent } from "../../shared/execution.ts";
import type {
    FileCheck,
    HostedOptions,
    HostedPlan,
} from "../../shared/hosted.ts";
import type { ApprovalBounds } from "../../shared/metering.ts";
import { requestApproval } from "../approvals/service.ts";
import { activeLease } from "../execution/live.ts";
import { stale } from "../execution/policy.ts";
import {
    executionTransaction,
    sendEvent,
    type ExecutionPrincipal,
} from "../execution/service.ts";
import { active, load, record } from "../execution/store.ts";
import { storeRunPatch, withRunWorkspace } from "../git/run-patch.ts";
import { resolveGitInput, validateGitRevision } from "../git/service.ts";
import { getItem } from "../items/store.ts";
import { openChannel } from "../models/channel.ts";
import { fingerprint, invalid, Rejection, sha256 } from "../write.ts";
import { agentOptions, execute } from "./protocol.ts";
import { publish } from "./publish.ts";

type Job = {
    db: DatabaseTarget;
    checks: FileCheck[];
    correction?: string;
    shutdown: AbortSignal;
    principal: ExecutionPrincipal;
    lease: Lease;
    plan: HostedPlan;
    executable: string;
    model: HostedOptions["models"][number];
    channel: Awaited<ReturnType<typeof openChannel>>;
};
type Payload<T extends RunEvent = RunEvent> = T extends RunEvent
    ? Omit<T, keyof Lease | "sequence" | "eventId">
    : never;
const running = new WeakMap<AbortSignal, Set<Promise<void>>>();
export async function drainHosted(signal: AbortSignal) {
    await Promise.all(running.get(signal) ?? []);
}
export function launchHosted(job: Job) {
    const jobs = running.get(job.shutdown) ?? new Set<Promise<void>>();
    running.set(job.shutdown, jobs);
    const task = attempts(job).catch(() => {
        // No client lines, tool output, paths or provider errors in diagnostics.
        // A missing stop receipt stays unconfirmed and expires into review.
        console.error(
            JSON.stringify({
                code: "HOSTED_RECEIPT_UNCONFIRMED",
                runId: job.lease.runId,
            }),
        );
    });
    jobs.add(task);
    void task.finally(() => jobs.delete(task));
}
function event(lease: Lease, sequence: number, payload: Payload) {
    return runEvent.parse({
        ...lease,
        eventId: crypto.randomUUID(),
        sequence,
        ...payload,
    });
}
async function terminate(
    job: Job,
    patch: string | undefined,
    body: string,
    dispatched: boolean,
) {
    const {
        db: { pool },
        lease,
        principal,
    } = job;
    // The host already verified this patch before discarding the workspace.
    // A revoked node cannot acknowledge exit; that must not roll back the handoff.
    if (patch)
        await executionTransaction(pool, async (client) => {
            const locked = await client.query(
                `select i.id from items i join execution_actions a on a.item_id=i.id
                 join execution_runs r on r.action_id=a.id join execution_hosts h on h.node_id=r.node_id
                 join installation s on s.generation=a.epoch
                 where i.id=$1 and a.id=$2 and a.actor_id=$3 and r.id=$4 and r.node_id=$5 and r.generation=$6
                 for update of i`,
                [
                    lease.itemId,
                    lease.actionId,
                    principal.actorId,
                    lease.runId,
                    principal.nodeId,
                    lease.generation,
                ],
            );
            if (locked.rowCount !== 1) stale();
            const { action, run } = await load(client, lease.runId);
            if (action.plan.operationId !== job.plan.operationId) stale();
            const payload = event(lease, run.sequence + 1, {
                type: "progress",
                progress: "隔离保留中断时的差异",
                blockers: body,
                next: "核对补丁后由负责人继续",
                patch,
            });
            await record(client, action, run, {
                kind: "progress",
                isolated: true,
                nodeId: principal.nodeId,
                operationId: payload.eventId,
                payload,
            });
        });
    await executionTransaction(pool, async (client) => {
        await getItem(client, principal.actorId, lease.itemId, true);
        const { run } = await load(client, lease.runId);
        if (run.state !== "stopping" && !active.includes(run.state)) return;
        await sendEvent(
            client,
            principal,
            event(lease, run.sequence + 1, {
                type: run.state === "stopping" ? "stopped" : "fail",
                body,
                effects: dispatched ? "unknown" : "none",
            }),
        );
    }).catch(async (error: unknown) => {
        // sendEvent commits a transition to stopping when the lease expired
        // between polling and teardown. Acknowledge our already-confirmed exit.
        if (!(error instanceof Rejection) || error.code !== "EXECUTION_STALE")
            throw error;
        await executionTransaction(pool, async (client) => {
            await getItem(client, principal.actorId, lease.itemId, true);
            const { run } = await load(client, lease.runId);
            if (run.state !== "stopping") throw error;
            await sendEvent(
                client,
                principal,
                event(lease, run.sequence + 1, {
                    type: "stopped",
                    body,
                    effects: dispatched ? "unknown" : "none",
                }),
            );
        });
    });
}
// A new socket, virtual key and approval belong to exactly one lease.
async function attempts(job: Job) {
    for (;;) {
        const next = await work(job).finally(job.channel.close);
        if (!next) return;
        job = next;
    }
}
async function correction(
    job: Job,
    reason: string,
    signal: AbortSignal,
): Promise<Job> {
    const { db, principal, lease, plan, model, executable, shutdown } = job;
    const channel = await openChannel(db, principal.workspaceId, shutdown);
    try {
        await preflight(executable, plan, model, channel.gatewaySocket, signal);
        const next = await modelGate(db.pool, principal.workspaceId).decide(
            () =>
                executionTransaction(db.pool, async (client) => {
                    signal.throwIfAborted();
                    return correct(client, principal, lease, reason);
                }),
        );
        return { ...job, lease: next, channel, correction: reason };
    } catch (e) {
        await channel.close();
        throw e;
    }
}
async function work(job: Job): Promise<Job | undefined> {
    const {
        db: { pool },
        plan,
        principal,
        channel,
        lease,
    } = job;
    const tx = <T>(fn: (client: PoolClient) => Promise<T>) =>
        executionTransaction(pool, fn);
    const stop = new AbortController();
    const signal = AbortSignal.any([channel.signal, stop.signal]);
    // Short transactions serialize on the item; approval and RPC waits hold no
    // connection. A heartbeat and an answer cannot consume the same sequence.
    const send = (data: Payload) =>
        tx(async (client) => {
            await getItem(client, principal.actorId, lease.itemId, true);
            const { run } = await load(client, lease.runId);
            signal.throwIfAborted();
            return sendEvent(
                client,
                principal,
                event(lease, run.sequence + 1, data),
            );
        });
    let renewing: Promise<void> | undefined;
    const timer = setInterval(() => {
        if (renewing || signal.aborted) return;
        renewing = send({ type: "heartbeat" })
            .then(
                () => {},
                () => stop.abort(),
            )
            .finally(() => {
                renewing = undefined;
            });
    }, 15000);
    let phase = "准备任务";
    let checkpoint: string | undefined;
    let dispatched = false;
    try {
        const { run } = await tx((c) => activeLease(c, lease));
        if (!run.deadline) stale();
        const deadline = new Date(run.deadline);
        async function wait<T>(
            fn: (c: PoolClient) => Promise<T | undefined>,
            cancel = signal,
        ): Promise<T> {
            for (;;) {
                cancel.throwIfAborted();
                const result = await tx(async (c) => {
                    await activeLease(c, lease);
                    return fn(c);
                });
                if (result !== undefined) return result;
                await delay(400, undefined, { signal: cancel });
            }
        }
        async function approve(
            scope: Pick<
                ApprovalBounds,
                "action" | "target" | "version" | "params"
            >,
            parameters: ApprovalRequest["parameters"],
        ) {
            const bounds = {
                ...scope,
                ...lease,
                maxMicros: 0,
                expiresAt: deadline.toISOString(),
            };
            const { id } = await tx((c) =>
                requestApproval(c, principal, {
                    operationId: crypto.randomUUID(),
                    bounds,
                    parameters,
                }),
            );
            await wait(async (client) => {
                const { rows } = await client.query<{ state: string }>(
                    "select state from execution_approvals where run_id=$1 and id=$2",
                    [lease.runId, id],
                );
                if (rows[0]?.state === "pending") return;
                if (rows[0]?.state !== "approved") invalid("本次动作未获批准");
                return true;
            });
            return { id, bounds };
        }
        async function askOwner(
            body: string,
            cancel: AbortSignal,
            write: boolean,
        ) {
            const ask = await send({ type: "ask", body });
            const answer = await wait(async (client) => {
                const { rows } = await client.query<{ reason: string }>(
                    "select payload->>'reason' as reason from execution_events where run_id=$1 and revision>$2 and kind='answer' and not isolated order by revision limit 1",
                    [lease.runId, ask.revision],
                );
                return rows[0]?.reason;
            }, cancel);
            cancel.throwIfAborted();
            if (!write) return;
            if (answer !== "批准") invalid("负责人拒绝了文件写入");
            await send({ type: "continue" });
        }
        phase = "审批模型";
        await send({
            type: "progress",
            progress: job.correction
                ? "修正尝试 · " + job.correction
                : "隔离预检已通过",
            blockers: "等待负责人审批模型调用",
            next: "仅使用已授权的基线材料",
        });
        const { model, limits } = plan;
        const { id } = await approve(
            {
                action: "model",
                target: model.providerId,
                version: fingerprint(model),
                params: fingerprint({ model, limits }),
            },
            { action: "model" },
        );
        const grant = await channel.activate(
            lease,
            id,
            plan.hosted.maxOutputTokens,
        );
        phase = "隔离执行";
        await send({
            type: "progress",
            progress: "已批准受控模型调用",
            blockers: "",
            next:
                plan.mode >= 3
                    ? "在确切文件范围内执行，按确认的文字规则自检"
                    : "执行代码修订，逐份确认文件写入",
        });
        let failure: unknown;
        const data = await withRunWorkspace(
            pool,
            principal,
            lease,
            plan.hosted.readOnly,
            async (workspace) => {
                try {
                    await execute(
                        {
                            ...agentOptions(job.executable, plan, job.model),
                            ...grant,
                            signal,
                            workspace,
                            deadline,
                        },
                        plan,
                        {
                            checks: job.checks,
                            correction: job.correction,
                            ask: askOwner,
                            async announce(progress, next) {
                                await send({
                                    type: "progress",
                                    progress,
                                    blockers: "",
                                    next,
                                });
                            },
                        },
                    );
                } catch (error) {
                    // Only the Git verifier can extract an interrupted workspace;
                    // never inspect arbitrary files while the process is running.
                    failure = error;
                }
            },
            async (result) => {
                checkpoint = result.patch;
            },
        );
        if (failure) throw failure;
        signal.throwIfAborted();
        phase = "核对候选补丁";
        if (plan.shadow) {
            const digest = sha256(data.patch);
            await send({
                type: "progress",
                progress: "影子差异 · SHA-256 " + digest,
                blockers: "",
                next: "仅供对照，不写入 Git 版本或正式候选",
                patch: data.patch,
            });
            checkpoint = undefined;
            clearInterval(timer);
            await renewing;
            await send({
                type: "submit",
                body: "影子检查点仅供对照，差异摘要：" + digest,
                attachmentIds: [],
                implementations: [],
            });
            return;
        }
        const receipt = await storeRunPatch(
            pool,
            principal,
            lease,
            crypto.randomUUID(),
            data,
        );
        const { revision, checkout } = await tx(async (c) => {
            await activeLease(c, lease);
            const revision = await validateGitRevision(
                c,
                principal.actorId,
                lease.itemId,
                receipt.id,
                plan.paths,
                lease.runId,
            );
            const checkout = await resolveGitInput(
                c,
                principal.actorId,
                lease.itemId,
                revision.checkoutId,
                true,
            );
            return { revision, checkout };
        });
        if (!revision.commit) stale();
        const wantsPR = plan.hosted.delivery === "pull_request";
        await send({
            type: "progress",
            progress: "候选提交 " + revision.commit,
            patch: revision.patch,
            blockers: "",
            next: wantsPR ? "分别核对推送和拉取请求授权" : "交付本地补丁",
        });
        checkpoint = undefined;
        if (job.checks.length) {
            phase = "核对约定规则";
            // A child may be reopened while files are being inspected. Capture
            // the basis before evaluation, never at adoption or on retry.
            const reviewed = new Map<string, string>();
            if (plan.mode === 4)
                await tx(async (client) => {
                    const { item } = await activeLease(client, lease);
                    for (const { conditionId } of job.checks) {
                        const scope = await requireDependencies(
                            client,
                            item,
                            principal.actorId,
                            [],
                            conditionId,
                        );
                        if (scope.length)
                            reviewed.set(conditionId, fingerprint(scope));
                    }
                });
            const results = await evaluateCandidate(
                checkout,
                revision,
                job.checks,
            );
            const failures: string[] = [];
            for (const [index, result] of results.entries()) {
                const failed = result.failed.length > 0;
                if (failed)
                    failures.push(
                        "#" +
                            (index + 1) +
                            " " +
                            JSON.stringify(result.path) +
                            ": " +
                            result.failed.join("、"),
                    );
                await send({
                    type: "progress",
                    progress: result.proof,
                    blockers: failed ? "规则未通过" : "",
                    next: "逐项核对，不自动签署",
                });
            }
            if (failures.length) {
                const reason = ("自检未通过：" + failures.join("；")).slice(
                    0,
                    8000,
                );
                phase = "重新核对修正授权";
                clearInterval(timer);
                await renewing;
                if (lease.generation <= plan.limits.retries)
                    return await correction(job, reason, signal);
                await send({
                    type: "fail",
                    body: reason + "。已达到修正上限，保留差异供负责人核对。",
                    effects: "none",
                });
                return;
            }
            if (plan.mode === 4) {
                phase = "送交人工验收";
                clearInterval(timer);
                await renewing;
                signal.throwIfAborted();
                await tx((client) =>
                    sendForReview(
                        client,
                        principal,
                        lease,
                        revision,
                        results,
                        reviewed,
                    ),
                );
                return;
            }
        }
        const body =
            "已核对 Git 基线与变更范围。候选提交：" +
            revision.commit +
            "。尚需独立验证。";
        if (wantsPR) {
            phase = "发布候选分支及拉取请求";
            await publish({
                pool,
                principal,
                lease,
                checkout,
                revision,
                title: plan.title,
                signal,
                approve,
                onDispatch() {
                    dispatched = true;
                },
            });
        }
        phase = "提交候选";
        clearInterval(timer);
        await renewing;
        const receiptEvent = await send({
            type: "submit",
            body,
            gitRevisionId: revision.id,
            attachmentIds: [],
            implementations: [],
        });
        if (receiptEvent.isolated || receiptEvent.state !== "submitted")
            stale();
    } catch (error) {
        clearInterval(timer);
        await renewing;
        await channel.close();
        const code = error instanceof Rejection ? "（" + error.code + "）" : "";
        const body =
            phase +
            "未完成" +
            code +
            "；执行器已停止。" +
            (dispatched
                ? "已尝试外部操作，请核对远端回执。"
                : "请核对授权、订单与执行记录。");
        await terminate(job, checkpoint, body, dispatched);
    } finally {
        clearInterval(timer);
    }
}

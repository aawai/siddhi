import type { PoolClient } from "pg";
import type {
    ActionView,
    AdoptResult,
    ExecutionOverview,
    RunCommand,
    RunEvent,
    RunView,
} from "../../shared/execution.ts";
import { itemCommand } from "../../shared/items.ts";
import { studioCapability } from "../../shared/studio.ts";
import { itemHandoffs } from "../handoffs/items.ts";
import { projectAccess } from "../identity/access.ts";
import { commandItem } from "../items/commands.ts";
import { getItem, type Item } from "../items/store.ts";
import {
    applyOnce,
    forbidden,
    invalid,
    notFound,
    Rejection,
} from "../write.ts";
import {
    assignedPlan,
    assignment,
    checkScope,
    promote,
    ready,
    validateBase,
} from "./actions.ts";
import { capabilityFor, issuerAccess, manage } from "./identity.ts";
import { materials, validateOutput } from "./materials.ts";
import { requireCurrentGrant } from "./revocation.ts";
import { checkAdmission, requireSettled } from "./orders.ts";
import { stale } from "./policy.ts";
import { requireMethod, requireMethodDispatch } from "../methods/policy.ts";
import {
    actionFields,
    active,
    history,
    load,
    queue,
    runFields,
    transition,
    type Action,
} from "./store.ts";

// The queue clock and history must agree with requireMethod, including
// the direct dependencies that ready() validates again before every claim.
function methodIssue(alias: "a" | "prior") {
    return `case when ${alias}.plan ? 'method' then (
    select case
        when exists(select from execution_method_revocations v where v.action_id=${alias}.id) then '原方法行动授权已撤销，请重新创建行动'
        when m.epoch<>s.generation then '恢复后请重新核准方法并创建行动'
        when m.source_revision<>d.revision then '方法来源修订已变化，请核准新版并重新创建行动'
        when exists(select from execution_methods newer where newer.document_id=m.document_id and newer.version>m.version and newer.approved_at is not null) then '方法已有新核准版，请按新版重新创建行动'
        when cap.disabled_at is not null then '方法绑定的能力已停用，请重新选择能力'
    end from execution_methods m join documents d on d.id=m.document_id
    join execution_capabilities cap on cap.id=m.capability_id cross join installation s
    where m.id=(${alias}.plan->'method'->>'id')::uuid
 ) end`;
}
const methodProblem = methodIssue("a");
const dependencyProblem = `exists(select from jsonb_array_elements_text(a.plan->'dependsOn') dep(id)
    join execution_actions prior on prior.id=dep.id::uuid and prior.item_id=a.item_id
    where ${methodIssue("prior")} is not null)`;
export async function overview(
    client: PoolClient,
    actorId: string,
    itemId: string,
): Promise<ExecutionOverview> {
    const item = await getItem(client, actorId, itemId);
    const handoffs = await itemHandoffs(client, actorId, itemId);
    const { rows } = await client.query<Action>(
        `select ${actionFields} from execution_actions a where a.item_id=$1 order by a.id desc`,
        [itemId],
    );
    // Pre-upgrade inspections can read actions before the method tables exist.
    // Resolve each method once, including those used by multiple dependants.
    let issues: Map<string, string> | undefined;
    if (rows.some((action) => action.plan.method)) {
        const methods = await client.query<{
            id: string;
            problem: string | null;
        }>(
            `select a.id,${methodProblem} as problem from execution_actions a
             where a.item_id=$1 and a.plan ? 'method'`,
            [itemId],
        );
        for (const { id, problem } of methods.rows) {
            if (problem) (issues ??= new Map()).set(id, problem);
        }
    }
    const actions: ActionView[] = [];
    for (const action of rows) {
        const { id, revision, state, candidateId, plan } = action;
        const missing: string[] = [];
        const problem = issues?.get(id);
        if (problem) missing.push(problem);
        if (issues && plan.dependsOn.some((dep) => issues.has(dep)))
            missing.push("前置行动的方法已失效，请重新核对前置成果并创建行动");
        let readable = true;
        try {
            await materials(client, actorId, item, plan, false);
        } catch (error) {
            if (!(
                error instanceof Rejection &&
                [404, 409, 422].includes(error.status)
            ))
                throw error;
            missing.push(
                error.status === 404 ? "材料不可访问" : "材料版本已变更",
            );
            readable = false;
            if (error.status === 409) {
                try {
                    await materials(
                        client,
                        actorId,
                        item,
                        plan,
                        false,
                        false,
                        true,
                    );
                    readable = true;
                } catch (previous) {
                    if (!(
                        previous instanceof Rejection &&
                        [404, 409, 422].includes(previous.status)
                    ))
                        throw previous;
                }
            }
        }
        const attempts = await client.query<RunView>(
            `select ${runFields} from execution_runs where action_id=$1 order by generation desc`,
            [id],
        );
        if (!attempts.rows.length && state === "review")
            missing.push(
                "恢复点之后该行动已启动，须由本机管理员按行动编号核对：" + id,
            );
        const runs = [];
        for (const run of attempts.rows)
            runs.push({
                ...run,
                events: !readable ? [] : await history(client, run.id, 0, true),
            });
        if (item.revision !== plan.revision)
            missing.push("事项或交付约定已更新，原运行不可写入");
        const {
            rows: [{ used }],
        } = await client.query<{ used: number }>(
            "select coalesce(sum(coalesce(actual_micros,reserved_micros)),0)::float8 as used from execution_orders where action_id=$1",
            [id],
        );
        actions.push({
            id,
            revision,
            state,
            candidateId,
            plan: readable ? plan : null,
            missing,
            runs,
            usedMicros: used,
            remainingMicros: Math.max(0, plan.limits.budgetMicros - used),
        });
    }
    return { itemRevision: item.revision, handoffs, actions };
}
// External reassignments and internal corrections consume the same attempt,
// deadline, scope and budget envelope. No resume after an unresolved effect.
export async function retryTarget(
    client: PoolClient,
    item: Item,
    action: Action,
    run: RunView,
    target?: Pick<RunCommand, "executor" | "nodeId">,
) {
    if (
        !["failed", "stopped"].includes(run.state) ||
        action.state !== run.state
    )
        invalid("请先核对原尝试及外部副作用");
    await requireSettled(client, run.id);
    if (run.generation > action.plan.limits.retries) invalid("已达到重试上限");
    const latest = await client.query(
        `select from execution_runs where action_id=$1 and (generation>$2 or deadline<=clock_timestamp())`,
        [action.id, run.generation],
    );
    if (latest.rowCount) stale();
    await validateBase(client, item, action);
    let plan = await assignedPlan(client, action, run);
    if (target) {
        if (!target.nodeId || target.nodeId === run.nodeId)
            invalid("请选择其他节点");
        plan = {
            ...plan,
            nodeId: target.nodeId,
            executor: target.executor ?? plan.executor,
        };
    }
    const cap = await assignment(client, item, plan);
    if (plan.method)
        await requireMethodDispatch(
            client,
            item,
            plan,
            action.epoch,
            cap.definition,
            action.id,
        );
    if (!(await ready(client, item, plan))) stale();
    await checkScope(client, item, plan);
    await checkAdmission(
        client,
        item,
        plan,
        cap.definition,
        action.epoch,
        action.id,
    );
    return plan;
}
export async function queueRetry(
    client: PoolClient,
    item: Item,
    action: Action,
    run: RunView,
    entry: Parameters<typeof queue>[4],
    target?: Pick<RunCommand, "executor" | "nodeId">,
) {
    const plan = await retryTarget(client, item, action, run, target);
    return queue(client, action, plan.nodeId!, run.generation + 1, entry);
}
export async function control(
    client: PoolClient,
    actorId: string,
    itemId: string,
    runId: string,
    input: RunCommand,
) {
    const item = await getItem(client, actorId, itemId, true);
    if (item.ownerId !== actorId) forbidden();
    const { action, run } = await load(client, runId);
    if (action.itemId !== itemId) notFound();
    const { workspaceId } = item;
    const { type, operationId } = input;
    return applyOnce(
        client,
        { actorId, workspaceId, operationId, command: "execution.control" },
        { runId, itemId, input },
        async (id) => {
            if ((await load(client, id)).action.itemId !== item.id) notFound();
            if (
                action.plan.method &&
                (type === "reassign" || type === "retry" || type === "answer")
            ) {
                await requireMethod(
                    client,
                    item,
                    action.plan,
                    action.plan.method,
                    action.id,
                );
                await materials(client, actorId, item, action.plan, true);
            }
        },
        async () => {
            if (run.revision !== input.revision) {
                // A lease renewal is not a change to the question being answered
                // or the attempt a person is stopping. Any other event is.
                if (
                    !["answer", "pause", "takeback"].includes(type) ||
                    input.revision >= run.revision
                )
                    stale();
                const { rows } = await client.query<{ unchanged: boolean }>(
                    "select count(*)=$3::bigint-$2::bigint and bool_and(kind='heartbeat') as unchanged from execution_events where run_id=$1 and revision>$2 and revision<=$3 and not isolated",
                    [runId, input.revision, run.revision],
                );
                if (!rows[0].unchanged) stale();
            }
            if (
                (type !== "reassign" && (input.executor || input.nodeId)) ||
                (type !== "reconcile" && input.result)
            )
                invalid("指令与参数不匹配");
            const entry = { kind: type, actorId, operationId, payload: input };
            switch (type) {
                case "answer": {
                    if (run.state !== "waiting" || run.answered)
                        invalid("当前没有待答问题");
                    await validateBase(client, item, action);
                    if (!(await ready(client, item, action.plan))) stale();
                    await assignment(
                        client,
                        item,
                        await assignedPlan(client, action, run),
                    );
                    await requireCurrentGrant(client, run.id);
                    return transition(client, action, run, "waiting", entry);
                }
                case "pause":
                case "takeback": {
                    if (!active.includes(run.state) && run.state !== "queued")
                        invalid("当前尝试不可接回");
                    const next = await transition(
                        client,
                        action,
                        run,
                        run.state === "queued" ? "stopped" : "stopping",
                        entry,
                    );
                    if (next.state === "stopped") await promote(client, item);
                    return next;
                }
                case "reconcile": {
                    if (
                        !input.result ||
                        (run.state !== "stopping" &&
                            !(
                                run.state === "review" &&
                                input.result === "stopped"
                            ))
                    )
                        invalid("须提供确认停止或待复核的依据");
                    if (input.result === "stopped")
                        await requireSettled(client, runId);
                    const next = await transition(
                        client,
                        action,
                        run,
                        input.result,
                        entry,
                    );
                    if (next.state === "stopped") await promote(client, item);
                    return next;
                }
                case "retry":
                case "reassign": {
                    if (action.plan.model)
                        invalid(
                            "站内行动须重新核对隔离环境及模型审批，不能改派到普通节点",
                        );
                    return queueRetry(
                        client,
                        item,
                        action,
                        run,
                        entry,
                        type === "reassign" ? input : undefined,
                    );
                }
            }
        },
    );
}
export async function adopt(
    client: PoolClient,
    actorId: string,
    itemId: string,
    runId: string,
    input: AdoptResult,
) {
    const item = await getItem(client, actorId, itemId, true);
    if (actorId !== item.assigneeId) forbidden();
    const { action, run } = await load(client, runId);
    if (action.itemId !== itemId) notFound();
    const { plan } = action;
    await materials(client, actorId, item, plan, true, false, true);
    return applyOnce(
        client,
        {
            actorId,
            workspaceId: item.workspaceId,
            operationId: input.operationId,
            command: "execution.adopt",
        },
        { itemId, runId, input },
        async (id) => {
            if (id !== itemId) notFound();
        },
        async () => {
            if (
                run.state !== "submitted" ||
                action.state !== "submitted" ||
                plan.shadow
            )
                invalid("只能人工采纳正式提交的待核对成果");
            if (item.revision !== input.revision) stale();
            await validateBase(client, item, action);
            if (!(await ready(client, item, plan))) stale();
            const cap =
                plan.capability.key === studioCapability.key
                    ? await assignment(client, item, plan)
                    : await capabilityFor(
                          client,
                          item.workspaceId,
                          plan.capability,
                      );
            const { rows } = await client.query<{
                payload: Extract<RunEvent, { type: "submit" }>;
            }>(
                `select payload from execution_events where run_id=$1 and kind='submit' and not isolated`,
                [run.id],
            );
            const event = rows[0]?.payload ?? notFound();
            const attachmentIds = await validateOutput(
                client,
                item,
                plan,
                cap.definition,
                event,
            );
            const { body, implementations } = event;
            const sources = plan.materials.flatMap((m) =>
                m.type === "document"
                    ? [
                          {
                              kind: "document",
                              documentId: m.id,
                              revision: m.revision,
                              digest: m.digest,
                          },
                      ]
                    : [],
            );
            const command = itemCommand.parse({
                ...input,
                type: "submit",
                body,
                implementations: input.implementations ?? implementations,
                attachmentIds,
                gitRevisionId: event.gitRevisionId,
                sources,
                agreementId: plan.agreementId,
            });
            const receipt = await commandItem(
                client,
                actorId,
                itemId,
                command,
                run.id,
            );
            const updated = await getItem(client, actorId, itemId);
            return {
                ...receipt,
                details: {
                    runId,
                    actionId: action.id,
                    candidateId: updated.candidateId,
                    gitRevisionId: event.gitRevisionId,
                },
            };
        },
    );
}

// Releasing an undispatched slot must wake eligible siblings. Only promote
// under the same item lock used by planners, and never as the disabling admin.
export async function wakeWaiting(client: PoolClient, action: Action) {
    const waiting = await client.query(
        `select from execution_actions where item_id=$1 and state='waiting' limit 1`,
        [action.itemId],
    );
    if (!waiting.rowCount) return;
    let item;
    try {
        item = await getItem(client, action.actorId, action.itemId, true);
    } catch (error) {
        if (error instanceof Rejection && error.status === 404) return;
        throw error;
    }
    await promote(client, item);
}
export async function disable(
    client: PoolClient,
    actorId: string,
    workspaceId: string,
    kind: "nodes" | "capabilities",
    id: string,
    operationId: string,
) {
    await manage(client, actorId, workspaceId);
    if (kind === "nodes") {
        const node = await client.query<{ projectId: string | null }>(
            `select project_id as "projectId" from execution_nodes where id=$1 and workspace_id=$2`,
            [id, workspaceId],
        );
        const { projectId } = node.rows[0] ?? notFound();
        if (projectId) await projectAccess(client, projectId, actorId, true);
    }
    return applyOnce(
        client,
        { workspaceId, actorId, command: "execution.disable", operationId },
        { kind, id },
        async (resource) => {
            if (resource !== id) notFound();
        },
        async () => {
            // Keep the item → grant → run lock order used by claims. A queued
            // withdrawal can wake another node on the same item below.
            await client.query(
                `select i.id from items i where exists(select from execution_actions a join execution_runs r on r.action_id=a.id where a.item_id=i.id and a.workspace_id=$2 and ${kind === "nodes" ? "r.node_id" : "a.capability_id"}=$1 and r.state in ('queued','claimed','running','waiting')) order by i.id for update`,
                [id, workspaceId],
            );
            const result = await client.query(
                `update execution_${kind} set disabled_at=clock_timestamp() where id=$1 and workspace_id=$2 and disabled_at is null`,
                [id, workspaceId],
            );
            if (!result.rowCount) notFound();
            // A concurrent promotion may have committed while UPDATE waited for
            // the grant. Never wait for its item in reverse order: the clock
            // drains skipped runs and a disabled grant cannot issue new work.
            const affected = await client.query<{ id: string }>(
                `select r.id from execution_runs r join execution_actions a on a.id=r.action_id join items i on i.id=a.item_id where ${kind === "nodes" ? "r.node_id" : "a.capability_id"}=$1 and r.state in ('queued','claimed','running','waiting') order by i.id,r.id for update of i skip locked for no key update of r skip locked`,
                [id],
            );
            for (const row of affected.rows) {
                const { run, action } = await load(client, row.id);
                await transition(
                    client,
                    action,
                    run,
                    run.state === "queued" ? "stopped" : "stopping",
                    { kind: "disabled", actorId, operationId },
                );
                if (run.state === "queued") await wakeWaiting(client, action);
            }
            return { id, revision: 2 };
        },
    );
}

// A lost worker is not a stopped worker. Never auto-dispatch on expiry.
export async function expireRuns(client: PoolClient) {
    const { rows } = await client.query<{
        id: string;
    }>(`select r.id from execution_runs r join execution_actions a on a.id=r.action_id join items i on i.id=a.item_id join execution_nodes n on n.id=r.node_id join execution_capabilities c on c.id=a.capability_id cross join installation s
      where r.state in ('queued','claimed','running','waiting') and (${methodProblem} is not null or ${dependencyProblem} or exists(select from execution_revocations v where v.run_id=r.id) or r.deadline<=clock_timestamp() or r.expires_at<=clock_timestamp() or c.disabled_at is not null or not (${issuerAccess}) or n.expires_at<=clock_timestamp() or a.epoch<>s.generation or n.disabled_at is not null or i.archived_at is not null or i.revision<>(a.plan->>'revision')::integer)
      order by i.id,r.id limit 100 for no key update of i,r skip locked`);
    for (const row of rows) {
        const { run, action } = await load(client, row.id);
        await transition(
            client,
            action,
            run,
            run.state === "queued" ? "stopped" : "stopping",
            { kind: "expired" },
        );
        if (run.state === "queued") await wakeWaiting(client, action);
    }
    return rows.length;
}

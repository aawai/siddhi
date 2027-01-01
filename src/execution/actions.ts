import type { PoolClient } from "pg";
import type { ActionPlan, RunView } from "../../shared/execution.ts";
import { activeAgreement } from "../delivery/agreements.ts";
import { resourceAccess } from "../identity/access.ts";
import { getItem, itemScope, type Item } from "../items/store.ts";
import {
    applyOnce,
    audit,
    forbidden,
    invalid,
    notFound,
    Rejection,
} from "../write.ts";
import { capabilityFor, liveNode } from "./identity.ts";
import { materials } from "./materials.ts";
import { requireMode } from "../delegation/policy.ts";
import { requireGeneration } from "../models/control.ts";
import { requireModel } from "../models/settings.ts";
import { checkAdmission } from "./orders.ts";
import { intersects, checkDelegation, stale } from "./policy.ts";
import { actionFields, queue, type Action } from "./store.ts";

export async function validateBase(
    client: PoolClient,
    item: Item,
    action: Pick<Action, "plan" | "actorId" | "candidateId" | "epoch">,
) {
    const { plan } = action;
    if (
        item.ownerId !== action.actorId ||
        item.revision !== plan.revision ||
        item.agreementId !== plan.agreementId ||
        item.candidateId !== action.candidateId
    )
        stale();
    if (
        item.kind !== "standard" ||
        !(item.status === "pending" || item.status === "working")
    )
        invalid("请先固定标准事项的有效约定并指定执行人");
    const result = await client.query(
        `select from installation where generation=$1 and not safe_mode for share`,
        [action.epoch],
    );
    if (!result.rowCount) stale();
    await resourceAccess(client, itemScope(item), action.actorId, true);
    // A material revision conflict is a stale execution, even when the same
    // document also invalidates the agreement snapshot.
    await materials(client, action.actorId, item, plan, true);
    await activeAgreement(client, item, action.actorId);
}
export async function assignment(
    client: PoolClient,
    item: Item,
    plan: ActionPlan,
) {
    const cap = await capabilityFor(client, item.workspaceId, plan.capability);
    const node = await liveNode(client, plan.nodeId ?? notFound());
    checkDelegation(plan, cap.definition, !!node.hosted);
    if (
        (node.hosted ?? node.kind) !== plan.executor ||
        node.workspaceId !== item.workspaceId ||
        node.projectId !== item.projectId ||
        !node.capabilities.some(
            (c) =>
                c.key === plan.capability.key &&
                c.version === plan.capability.version,
        )
    )
        notFound();
    if (node.hosted) {
        if (node.actorId !== item.ownerId || !plan.model || !node.aiGeneration)
            notFound();
        await requireGeneration(client, item.workspaceId, node.aiGeneration);
        await requireMode(client, item, plan.mode);
        const model = await requireModel(client, item.workspaceId, plan.model);
        if (model.info.text.supported !== true || !model.info.contextTokens)
            invalid("请先核实文本能力和上下文上限");
        if (
            model.inputMicrosPerMillion === null ||
            model.outputMicrosPerMillion === null
        )
            invalid("未确认报价，不可派发");
        if (
            (model.inputMicrosPerMillion || model.outputMicrosPerMillion) &&
            !plan.limits.budgetMicros
        )
            invalid("本次没有付费授权");
    }
    if (node.actorId !== item.ownerId) {
        await resourceAccess(client, itemScope(item), node.actorId, true);
        await materials(client, node.actorId, item, plan, true);
    }
    return cap;
}
export async function assignedPlan(
    client: PoolClient,
    action: Action,
    run: RunView,
): Promise<ActionPlan> {
    if (run.nodeId === action.plan.nodeId) return action.plan;
    const { rows } = await client.query<{ kind: "external" | "node" }>(
        "select kind from execution_nodes where id=$1",
        [run.nodeId],
    );
    return { ...action.plan, nodeId: run.nodeId, executor: rows[0].kind };
}
export async function ready(client: PoolClient, item: Item, plan: ActionPlan) {
    if (!plan.dependsOn.length) return true;
    // Edges only point to immutable, already existing plans in this item.
    const { rows } = await client.query<Action>(
        `select ${actionFields} from execution_actions a where a.item_id=$1 and a.id=any($2::uuid[])`,
        [item.id, plan.dependsOn],
    );
    if (rows.length !== plan.dependsOn.length) notFound();
    for (const action of rows) {
        if (action.plan.shadow) invalid("影子对照不能作为正式行动的前置成果");
        await validateBase(client, item, action);
    }
    return rows.every((a) => a.state === "submitted");
}
export async function checkScope(
    client: PoolClient,
    item: Item,
    plan: ActionPlan,
) {
    // A restored point may predate an action but not its parent item.
    // Shadow runs see only their frozen input. They cannot reserve or commit edits.
    if (plan.shadow) return;
    const { rows } = await client.query<Pick<ActionPlan, "paths" | "mode">>(
        `select plan->'paths' as paths,(plan->>'mode')::int as mode from execution_actions where item_id=$1 and state in ('ready','active','stopping','review') and not (plan->>'shadow')::boolean
         union all select s.paths,0 from execution_recovery r join installation i on i.generation=r.epoch
         cross join lateral jsonb_to_recordset(r.outcome->'missingScopes') s(item_id uuid,paths jsonb)
         where r.reviewed_at is null and s.item_id=$1`,
        [item.id],
    );
    if (
        rows.some(
            (other) =>
                plan.mode === 4 ||
                other.mode === 4 ||
                intersects(plan.paths, other.paths),
        )
    )
        invalid("已有行动占用此写入范围，请先停止并核对");
}
export async function planAction(
    client: PoolClient,
    actorId: string,
    itemId: string,
    plan: ActionPlan,
    hosted = false,
) {
    if (
        !hosted &&
        (plan.model || plan.executor === "omp" || plan.executor === "codex")
    )
        invalid("请通过站内隔离入口委托模型");
    const item = await getItem(client, actorId, itemId, true);
    if (item.ownerId !== actorId) forbidden();
    const { workspaceId, candidateId } = item;
    return applyOnce(
        client,
        {
            actorId,
            workspaceId,
            operationId: plan.operationId,
            command: "execution.plan",
        },
        { itemId, plan },
        async (id) => {
            const prior = await client.query(
                `select from execution_actions where item_id=$1 and id=$2`,
                [itemId, id],
            );
            if (!prior.rowCount) notFound();
            await materials(client, actorId, item, plan, true);
        },
        async () => {
            const epoch = (
                await client.query<{ generation: number }>(
                    "select generation from installation",
                )
            ).rows[0].generation;
            await validateBase(client, item, {
                actorId,
                plan,
                candidateId,
                epoch,
            });
            const cap = await assignment(client, item, plan);
            await checkAdmission(client, item, plan, cap.definition, epoch);
            const available = await ready(client, item, plan);
            if (available) await checkScope(client, item, plan);
            const { rows } = await client.query<Action>(
                `insert into execution_actions as a(workspace_id,item_id,actor_id,candidate_id,capability_id,epoch,plan,state) values($1,$2,$3,$4,$5,$6,$7,$8) returning ${actionFields}`,
                [
                    workspaceId,
                    itemId,
                    actorId,
                    candidateId,
                    cap.id,
                    epoch,
                    plan,
                    available ? "ready" : "waiting",
                ],
            );
            const action = rows[0];
            if (available)
                await queue(client, action, plan.nodeId!, 1, {
                    kind: "queued",
                    actorId,
                    operationId: plan.operationId,
                });
            return {
                id: action.id,
                revision: action.revision,
                details: { itemId, state: action.state },
            };
        },
    );
}
async function requireReady(client: PoolClient, item: Item, action: Action) {
    const { plan } = action;
    if (!(await ready(client, item, plan))) invalid("前置行动尚未完成");
    await validateBase(client, item, action);
    const cap = await assignment(client, item, plan);
    await checkScope(client, item, plan);
    await checkAdmission(
        client,
        item,
        plan,
        cap.definition,
        action.epoch,
        action.id,
    );
}
// Budget replenishment is not approval to resume work. A previously blocked
// owner can explicitly request a fresh check without recreating the action.
export async function recheckAction(
    client: PoolClient,
    actorId: string,
    itemId: string,
    actionId: string,
    operationId: string,
) {
    const item = await getItem(client, actorId, itemId, true);
    if (item.ownerId !== actorId) forbidden();
    const action =
        (
            await client.query<Action>(
                `select ` +
                    actionFields +
                    ` from execution_actions a where item_id=$1 and id=$2`,
                [itemId, actionId],
            )
        ).rows[0] ?? notFound();
    return applyOnce(
        client,
        {
            workspaceId: item.workspaceId,
            actorId,
            operationId,
            command: "execution.recheck",
        },
        { itemId, actionId },
        async () => {
            await materials(client, actorId, item, action.plan, true);
        },
        async () => {
            if (action.state !== "waiting") stale();
            await requireReady(client, item, action);
            await queue(client, action, action.plan.nodeId!, 1, {
                kind: "queued",
                actorId,
                operationId,
            });
            return {
                id: action.id,
                revision: action.revision + 1,
                details: { itemId, state: "ready" },
            };
        },
    );
}
export async function promote(client: PoolClient, item: Item) {
    const { rows } = await client.query<Action>(
        `select ${actionFields} from execution_actions a where item_id=$1 and state='waiting' order by id`,
        [item.id],
    );
    for (const action of rows) {
        const { plan } = action;
        try {
            await requireReady(client, item, action);
        } catch (error) {
            if (
                error instanceof Rejection &&
                [404, 409, 422].includes(error.status)
            )
                continue;
            throw error;
        }
        await queue(client, action, plan.nodeId!, 1, { kind: "queued" });
        await audit(client, {
            actorId: null,
            workspaceId: item.workspaceId,
            command: "execution.ready",
            resourceId: action.id,
            details: { itemId: item.id },
        });
    }
}

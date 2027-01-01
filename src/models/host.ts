import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import type { ActionPlan, Lease } from "../../shared/execution.ts";
import type { ApprovalBounds } from "../../shared/metering.ts";
import { gatewayGrant } from "../../shared/metering.ts";
import { consumeApproval } from "../approvals/service.ts";
import { planAction } from "../execution/actions.ts";
import { liveNode } from "../execution/identity.ts";
import { activeLease } from "../execution/live.ts";
import { getItem } from "../items/store.ts";
import { applyOnce, forbidden, invalid, notFound, sha256 } from "../write.ts";
import { requireGeneration } from "./control.ts";

// This identity has no retrievable Bearer credential. It cannot be issued by
// the node API or used by an externally connected executor. The hosted caller
// holds the dispatch gate and has preflighted this sandbox and binary.
export async function enqueueHosted(
    client: PoolClient,
    actorId: string,
    itemId: string,
    plan: ActionPlan,
) {
    const item = await getItem(client, actorId, itemId, true);
    const { workspaceId, projectId } = item;
    if (item.ownerId !== actorId) forbidden();
    if (plan.nodeId || !plan.model || !["omp", "codex"].includes(plan.executor))
        invalid("只允许由本站绑定已隔离的执行器");
    const generation = await requireGeneration(client, workspaceId);
    let replayed = false;
    const node = await applyOnce(
        client,
        {
            actorId,
            workspaceId,
            command: "ai.host",
            operationId: plan.operationId,
        },
        { itemId, plan },
        async (id) => {
            await liveNode(client, id);
            replayed = true;
        },
        async () => {
            const { rows } = await client.query<{ id: string }>(
                `insert into execution_nodes(workspace_id,project_id,actor_id,name,kind,capabilities,token_hash,epoch,expires_at)
            select $1,$2,$3,$4,'node',$5,$6,generation,clock_timestamp()+interval '24 hours' from installation where not safe_mode returning id`,
                [
                    workspaceId,
                    projectId,
                    actorId,
                    plan.executor,
                    JSON.stringify([plan.capability]),
                    sha256(randomBytes(32).toString("hex")),
                ],
            );
            const id = rows[0]?.id ?? notFound();
            await client.query(
                "insert into execution_hosts(node_id,executor,generation) values($1,$2,$3)",
                [id, plan.executor, generation],
            );
            return { id, revision: 1 };
        },
    );
    const action = await planAction(
        client,
        actorId,
        itemId,
        { ...plan, nodeId: node.id },
        true,
    );
    return { action, principal: await liveNode(client, node.id), replayed };
}

// Grants are held only in this installation process and never replayed at
// boot. The approval is consumed once, before the agent receives a virtual key.
export async function authorizeGateway(
    client: PoolClient,
    lease: Lease,
    approvalId: string,
    maxOutputTokens: number,
) {
    const { item, plan, run } = await activeLease(client, lease);
    if (
        !plan.model ||
        plan.control !== "strict" ||
        !run.deadline ||
        (plan.hosted && maxOutputTokens !== plan.hosted.maxOutputTokens)
    )
        invalid("当前运行不支持受控模型");
    const generation = await requireGeneration(client, item.workspaceId);
    const { rows } = await client.query<{ bounds: ApprovalBounds }>(
        "select bounds from execution_approvals where id=$1 and run_id=$2 and state='approved'",
        [approvalId, lease.runId],
    );
    const bounds = rows[0]?.bounds ?? notFound();
    if (
        bounds.action !== "model" ||
        bounds.maxMicros !== plan.limits.budgetMicros
    )
        invalid("审批与模型预算不符");
    const grant = gatewayGrant.parse({
        ...lease,
        model: plan.model,
        maxOutputTokens,
        maxMicros: plan.limits.budgetMicros,
        expiresAt: new Date(
            Math.min(
                Date.now() + 15 * 60 * 1000,
                Date.parse(bounds.expiresAt),
                Date.parse(run.deadline),
            ),
        ).toISOString(),
    });
    await consumeApproval(client, approvalId, bounds, crypto.randomUUID());
    return {
        grant,
        approvalId,
        workspaceId: item.workspaceId,
        generation,
        toolRun: !!plan.hosted,
    };
}
export type Permission = Awaited<ReturnType<typeof authorizeGateway>>;

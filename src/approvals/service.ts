import type { PoolClient } from "pg";
import {
    approvalRequest,
    type ApprovalDecision,
    type ApprovalRequest,
} from "../../shared/approvals.ts";
import type { ActionPlan, Capability } from "../../shared/execution.ts";
import { id } from "../../shared/identity.ts";
import { approvalBounds, type ApprovalBounds } from "../../shared/metering.ts";
import { modelChecks } from "../../shared/hosted.ts";
import { criteria } from "../hosted/criteria.ts";
import { activeLease } from "../execution/live.ts";
import { stale } from "../execution/policy.ts";
import {
    authorizeRun,
    nodeReceiptOnce,
    type ExecutionPrincipal,
} from "../execution/service.ts";
import { resolveGitInput, validateGitRevision } from "../git/service.ts";
import { getItem, type Item } from "../items/store.ts";
import {
    applyOnce,
    audit,
    fingerprint,
    forbidden,
    invalid,
    notFound,
} from "../write.ts";

type Scope = { item: Item; plan: ActionPlan; capability: Capability };

async function ownerScope(
    client: PoolClient,
    actorId: string,
    itemId: string,
    bounds: ApprovalBounds,
) {
    const item = await getItem(client, actorId, itemId, true);
    if (item.ownerId !== actorId) forbidden();
    if (itemId !== bounds.itemId) notFound();
    const scoped = await client.query(
        `select from execution_runs r join execution_actions a on a.id=r.action_id
         where r.id=$1 and a.item_id=$2`,
        [bounds.runId, itemId],
    );
    if (!scoped.rowCount) notFound();
    return activeLease(client, bounds);
}

// Approval is an additional gate, never a grant. In particular a Git permission
// does not name a repository: take that only from the frozen, readable checkout.
async function checkScope(
    client: PoolClient,
    { item, plan, capability }: Scope,
    bounds: ApprovalBounds,
) {
    const { action, target, version, maxMicros } = bounds;
    if (
        (plan.shadow && (action !== "model" || !plan.hosted || maxMicros)) ||
        maxMicros > plan.limits.budgetMicros
    )
        invalid("动作超过行动授权或费用上限");
    if (action === "push" || action === "pull_request") {
        if (plan.hosted?.delivery === "patch")
            invalid("本行动仅可交付补丁，不允许远程发布");
        const source = plan.materials.find((m) => m.type === "git");
        if (!source || !capability.permissions.includes("git") || maxMicros)
            invalid("此行动没有免费 Git 操作授权");
        const checkout = await resolveGitInput(
            client,
            item.ownerId,
            item.id,
            source.id,
            true,
        );
        if (checkout.repository !== target || checkout.digest !== version)
            stale();
    } else if (action === "model") {
        const { model, limits } = plan;
        if (
            !model ||
            !limits.maxCalls ||
            !capability.permissions.includes("model")
        )
            invalid("此行动没有模型调用授权");
        if (
            target !== model.providerId ||
            version !== fingerprint(model) ||
            bounds.params !== fingerprint({ model, limits })
        )
            stale();
    } else if (action === "paid_tool") {
        if (
            !capability.permissions.includes("tool") ||
            capability.metering !== "gateway" ||
            capability.lookup !== "byOperation" ||
            !plan.limits.maxCalls ||
            !maxMicros
        )
            invalid("此行动没有付费工具授权");
        if (target !== capability.key || version !== fingerprint(capability))
            stale();
    } else invalid("不支持此审批动作");
}

async function describe(
    client: PoolClient,
    scope: Scope,
    { bounds, parameters }: ApprovalRequest,
) {
    if (bounds.action !== parameters.action) stale();
    await checkScope(client, scope, bounds);
    const { plan, item } = scope;
    if (parameters.action === "model") {
        const model = plan.model!;
        const summary = `模型 ${model.modelId}（版本 ${model.modelRevision}）· 服务商版本 ${model.providerRevision} · 行动上限 ${plan.limits.maxCalls} 次`;
        if (!plan.hosted) return summary;
        const source = plan.materials.find((m) => m.type === "git") ?? stale();
        const checkout = await resolveGitInput(
            client,
            item.ownerId,
            item.id,
            source.id,
            true,
        );
        return [
            summary,
            `L${plan.mode} · ${plan.shadow ? "仅影子对照，不入正式版本" : plan.mode === 4 ? "通过约定规则后自动送验，仍需人工签署" : "只交候选，人工采纳"} · 最多修正 ${plan.limits.retries} 次`,
            plan.mode >= 3
                ? "限列出的确切文件，不逐份确认写入；仅在自检不通过时另开尝试，须重新审批且共享行动的时间和调用上限。"
                : "写入每份文件前另行询问。",
            `一次授权本次运行内的免费调用，每次最多 ${plan.hosted.maxOutputTokens} 个输出 Token。`,
            `行动：${plan.title} · ${plan.executor} · 运行 ${bounds.runId}`,
            `基线：${checkout.repository} · ${checkout.baseline}`,
            `可改：${JSON.stringify(plan.paths.allow)} · 禁止：${JSON.stringify(plan.paths.deny)} · 只读：${JSON.stringify(plan.hosted.readOnly)}`,
            ...(plan.mode >= 3
                ? [
                      "发送的文字规则：" +
                          JSON.stringify(
                              modelChecks(await criteria(client, item, plan)),
                          ),
                  ]
                : []),
            `任务：${plan.task}`,
            `停止条件：${plan.stop}`,
        ].join("\n");
    }
    if (bounds.params !== fingerprint(parameters)) stale();
    if (parameters.action === "paid_tool") {
        if (parameters.quoteMicros !== bounds.maxMicros) stale();
        return `工具 ${plan.capability.key}（版本 ${plan.capability.version}）· 报价 ${parameters.quoteMicros} 微单位 · 参数摘要 ${parameters.parametersDigest}`;
    }
    const revision = await validateGitRevision(
        client,
        item.ownerId,
        item.id,
        parameters.revisionId,
        plan.paths,
        bounds.runId,
    );
    if (
        !plan.materials.some(
            (m) => m.type === "git" && m.id === revision.checkoutId,
        ) ||
        revision.commit !== parameters.commit
    )
        stale();
    const change = `提交 ${revision.commit} · 基线 ${revision.baseline}`;
    if (parameters.action === "push")
        return `推送到分支 ${parameters.ref} · ${change}`;
    if (parameters.ref === parameters.base) invalid("来源和目标分支不能相同");
    return `从 ${parameters.ref} 向 ${parameters.base} 创建 PR · ${change} · 标题：${parameters.title}`;
}

function details(bounds: ApprovalBounds) {
    const { runId, action, authGeneration, maxMicros } = bounds;
    return { runId, action, authGeneration, maxMicros };
}

// Recheck both clocks in the mutation, after any receipt or row lock wait.
const current = `r.expires_at>clock_timestamp() and r.deadline>clock_timestamp()
    and $1::timestamptz>clock_timestamp()`;

async function propose(
    client: PoolClient,
    scope: Scope,
    data: ApprovalRequest,
    principal?: ExecutionPrincipal,
) {
    const { bounds, parameters } = data;
    const description = await describe(client, scope, data);
    const { rows } = await client.query<{ id: string; revision: number }>(
        `insert into execution_approvals(run_id,actor_id,bounds,description,fingerprint)
         select r.id,$3,$4,$5,$6 from execution_runs r where r.id=$2 and ${current}
         returning id,revision`,
        [
            bounds.expiresAt,
            bounds.runId,
            principal?.actorId ?? scope.item.ownerId,
            bounds,
            description,
            fingerprint({ bounds, description }),
        ],
    );
    return {
        ...(rows[0] ?? stale()),
        details: {
            ...details(bounds),
            nodeId: principal?.nodeId,
            revisionId:
                "revisionId" in parameters ? parameters.revisionId : undefined,
        },
    };
}

// Internal runtime caller only, with a freshly authenticated executor identity.
export async function requestApproval(
    client: PoolClient,
    principal: ExecutionPrincipal,
    input: ApprovalRequest,
) {
    const parsed = approvalRequest.safeParse(input);
    if (!parsed.success) invalid("审批申请无效");
    const { data } = parsed;
    const { bounds, operationId } = data;
    return nodeReceiptOnce(client, principal, bounds.runId, data, async () => {
        const scope = await authorizeRun(client, principal, bounds);
        const { id, revision, details } = await propose(
            client,
            scope,
            data,
            principal,
        );
        await audit(client, {
            workspaceId: scope.item.workspaceId,
            actorId: principal.actorId,
            command: "approval.propose",
            operationId,
            resourceId: id,
            details: { ...details, revision },
        });
        return { id, revision, operationId };
    });
}

export async function requestAsOwner(
    client: PoolClient,
    actorId: string,
    itemId: string,
    data: ApprovalRequest,
) {
    const scope = await ownerScope(client, actorId, itemId, data.bounds);
    return applyOnce(
        client,
        {
            workspaceId: scope.item.workspaceId,
            actorId,
            operationId: data.operationId,
            command: "approval.request",
        },
        { data, nodeId: undefined },
        async (approvalId) => {
            await existing(client, approvalId, data.bounds.runId);
        },
        () => propose(client, scope, data),
    );
}

async function existing(client: PoolClient, approvalId: string, runId: string) {
    const { rows } = await client.query<{
        fingerprint: string;
        description: string;
        bounds: ApprovalBounds;
    }>(
        `select fingerprint,description,bounds from execution_approvals
         where id=$1 and run_id=$2 for update`,
        [approvalId, runId],
    );
    return rows[0] ?? notFound();
}

async function match(
    client: PoolClient,
    scope: Scope,
    approvalId: string,
    bounds: ApprovalBounds,
) {
    const row = await existing(client, approvalId, bounds.runId);
    if (
        fingerprint({ bounds, description: row.description }) !==
            row.fingerprint ||
        fingerprint(row.bounds) !== fingerprint(bounds)
    )
        stale();
    await checkScope(client, scope, bounds);
    if (bounds.action === "push" || bounds.action === "pull_request") {
        const { rows } = await client.query<{ revisionId: string }>(
            `select details->>'revisionId' as "revisionId" from audit
             where resource_id=$1 and workspace_id=$2
             and command in ('approval.request','approval.propose') for share`,
            [approvalId, scope.item.workspaceId],
        );
        if (rows.length !== 1) stale();
        const revision = await validateGitRevision(
            client,
            scope.item.ownerId,
            scope.item.id,
            rows[0].revisionId,
            scope.plan.paths,
            bounds.runId,
        );
        if (
            !scope.plan.materials.some(
                (m) => m.type === "git" && m.id === revision.checkoutId,
            )
        )
            stale();
    }
}

export async function decideApproval(
    client: PoolClient,
    actorId: string,
    itemId: string,
    data: ApprovalDecision,
) {
    const { approvalId, bounds, allow, reason, operationId } = data;
    const scope = await ownerScope(client, actorId, itemId, bounds);
    return applyOnce(
        client,
        {
            workspaceId: scope.item.workspaceId,
            actorId,
            operationId,
            command: "approval.decide",
        },
        data,
        async (prior) => {
            await existing(client, prior, bounds.runId);
        },
        async () => {
            await match(client, scope, approvalId, bounds);
            const state = allow ? "approved" : "denied";
            const { rows } = await client.query<{
                id: string;
                revision: number;
            }>(
                `update execution_approvals p set state=$3,decided_by=$4,reason=$5,
                 decided_at=clock_timestamp(),revision=p.revision+1 from execution_runs r
                 where p.id=$2 and p.run_id=r.id and p.state='pending' and ${current}
                 returning p.id,p.revision`,
                [bounds.expiresAt, approvalId, state, actorId, reason],
            );
            return {
                ...(rows[0] ?? stale()),
                details: { ...details(bounds), state },
            };
        },
    );
}

// Call inside the authenticated effect's transaction, with bounds derived from
// the actual intent. Even the same operation must never get a second dispatch.
export async function consumeApproval(
    client: PoolClient,
    approvalId: string,
    bounds: ApprovalBounds,
    operationId: string,
): Promise<void> {
    if (
        !approvalBounds.safeParse(bounds).success ||
        !id.safeParse(operationId).success ||
        !id.safeParse(approvalId).success
    )
        invalid("审批范围或操作编号无效");
    const scope = await activeLease(client, bounds);
    if (scope.run.state !== "claimed" && scope.run.state !== "running") stale();
    await match(client, scope, approvalId, bounds);
    await client.query(
        `select pg_advisory_xact_lock(hashtextextended('approval.consume:' || $1::uuid::text,0))`,
        [operationId],
    );
    const { rows } = await client.query<{ revision: number }>(
        `update execution_approvals p set state='consumed',consumed_at=clock_timestamp(),
         consumption_id=$3,revision=p.revision+1 from execution_runs r
         where p.id=$2 and p.run_id=r.id and p.state='approved' and p.decided_by=$4
         and r.state in ('claimed','running')
         and r.generation=$5 and r.auth_generation=$6
         and exists(select from execution_nodes n where n.id=r.node_id
                    and n.disabled_at is null and n.expires_at>clock_timestamp())
         and not exists(select from execution_approvals where consumption_id=$3)
         and ${current} returning p.revision`,
        [
            bounds.expiresAt,
            approvalId,
            operationId,
            scope.item.ownerId,
            bounds.generation,
            bounds.authGeneration,
        ],
    );
    const { revision } = rows[0] ?? stale();
    await audit(client, {
        workspaceId: scope.item.workspaceId,
        actorId: null,
        command: "approval.consume",
        operationId,
        resourceId: approvalId,
        details: { ...details(bounds), revision },
    });
}

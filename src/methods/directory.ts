import type { PoolClient } from "pg";
import type { ActionPlan, Capability } from "../../shared/execution.ts";
import type {
    Method,
    MethodDirectory,
    Recommendation,
} from "../../shared/methods.ts";
import { getItem, type Item } from "../items/store.ts";
import { directory } from "../execution/identity.ts";
import { materials } from "../execution/materials.ts";
import { checkLimits } from "../metering/budgets.ts";
import { Rejection, notFound } from "../write.ts";
import { recentPresence, unboundTool } from "./policy.ts";
import { retryTarget } from "../execution/control.ts";
import { load } from "../execution/store.ts";
import { stale } from "../execution/policy.ts";
import { methodChannel, modelMaintenance } from "../../shared/methods.ts";

type Entry = Omit<Method, "candidates" | "feedback" | "approvable"> & {
    generation: number;
};
type Evidence = {
    itemId: string;
    plan: ActionPlan;
    nodeId: string;
    failed: boolean;
    feedback: Method["feedback"][number] | null;
    settledMicros: number | null;
    settlements: number;
};

async function history(client: PoolClient, actorId: string, item: Item) {
    // Credentials for one item do not make other items' results public. Limit the
    // query to the same audience, then recheck the concrete materials as well.
    const { rows } = await client.query<Evidence>(
        `select a.item_id as "itemId",a.plan,r.node_id as "nodeId",r.state='failed' as failed,
 case when f.run_id is not null then json_build_object('runId',r.id,'verdict',f.verdict,'evidence',f.evidence,'actor',json_build_object('id',u.id,'handle',u.handle)) end feedback,
 o.total as "settledMicros",o.samples as settlements
 from items t join execution_actions a on a.item_id=t.id join execution_runs r on r.action_id=a.id
 left join execution_feedback f on f.run_id=r.id left join accounts u on u.id=f.actor_id
 cross join lateral (select sum(actual_micros)::float8 total,count(*)::int samples from execution_orders where action_id=a.id and run_id=r.id and state='settled') o
 where t.workspace_id=$1 and t.project_id is not distinct from $2::uuid and not t.private and t.archived_at is null
 and a.plan ? 'method' and not (a.plan->>'shadow')::boolean and (r.state in ('failed','submitted') or o.samples>0) order by r.id desc`,
        [item.workspaceId, item.projectId],
    );
    const byMethod = new Map<string, Evidence[]>();
    for (const row of rows) {
        try {
            const original =
                row.itemId === item.id
                    ? item
                    : await getItem(client, actorId, row.itemId);
            await materials(
                client,
                actorId,
                original,
                row.plan,
                false,
                false,
                true,
            );
        } catch (error) {
            if (
                error instanceof Rejection &&
                [404, 409, 422].includes(error.status)
            )
                continue;
            throw error;
        }
        const key = row.plan.method!.id;
        const group = byMethod.get(key);
        if (group) group.push(row);
        else byMethod.set(key, [row]);
    }
    return byMethod;
}
function evidence(
    rows: Evidence[],
    nodeId: string | null,
    executor: Recommendation["executor"],
    online: boolean,
    reason: string | null,
): Recommendation {
    let useful = 0,
        rework = 0,
        failed = 0,
        negativeAttempts = 0,
        settlements = 0,
        total = 0;
    for (const row of rows) {
        if (nodeId ? row.nodeId !== nodeId : row.plan.executor !== executor)
            continue;
        if (row.failed) failed++;
        if (row.failed || row.feedback?.verdict === "rework")
            negativeAttempts++;
        if (row.feedback?.verdict === "useful") useful++;
        else if (row.feedback?.verdict === "rework") rework++;
        settlements += row.settlements;
        total += row.settledMicros ?? 0;
    }
    return {
        nodeId,
        executor,
        online,
        reason,
        useful,
        rework,
        failed,
        negativeAttempts,
        settlements,
        settledMicros: settlements ? total : null,
    };
}
// Prefer fewer failures and returns, then more reviewed results and a lower
// observed cost per order. An absent observation never beats a known zero.
export function compareCandidates(a: Recommendation, b: Recommendation) {
    const cost = (x: Recommendation) =>
        x.settledMicros === null ? Infinity : x.settledMicros / x.settlements;
    return (
        Number(!!a.reason) - Number(!!b.reason) ||
        a.negativeAttempts - b.negativeAttempts ||
        b.useful - a.useful ||
        (cost(a) === cost(b) ? 0 : cost(a) - cost(b))
    );
}
async function budgetReason(
    client: PoolClient,
    item: Item,
    generation: number,
    cap: Capability,
) {
    try {
        await checkLimits(client, { generation }, item, cap.estimateMicros);
        return null;
    } catch (error) {
        if (
            error instanceof Rejection &&
            ["PAYMENT_FROZEN", "BUDGET_EXHAUSTED"].includes(error.code)
        )
            return error.message;
        throw error;
    }
}
export async function methods(
    client: PoolClient,
    actorId: string,
    itemId: string,
): Promise<MethodDirectory> {
    const item = await getItem(client, actorId, itemId);
    if (item.private) notFound();
    const { canManage, capabilities, nodes } = await directory(
        client,
        actorId,
        item.workspaceId,
    );
    // Fetch the contributor picker and evaluate approval against the same
    // snapshot, even if project access changed since the item was opened.
    const { rows: members } = await client.query<
        MethodDirectory["members"][number]
    >(
        `select u.id,u.handle from members m join accounts u on u.id=m.user_id join workspaces w on w.id=m.workspace_id
        where m.workspace_id=$1 and m.active and u.disabled_at is null and (w.personal_owner is null or w.personal_owner=u.id)
          and ($2::uuid is null or exists(select from projects p where p.id=$2 and p.workspace_id=m.workspace_id and p.archived_at is null
            and (not p.private or exists(select from project_members pm where pm.project_id=p.id and pm.user_id=m.user_id))))
        order by u.id`,
        [item.workspaceId, item.projectId],
    );
    const { rows } = await client.query<Entry>(
        ` select m.id,m.document_id as "documentId",m.source_revision as "sourceRevision",m.version,m.capability_id as "capabilityId",m.scope,m.instructions,r.title,i.generation,
 json_build_object('id',u.id,'handle',u.handle) maintainer,
 (select coalesce(json_agg(json_build_object('id',a.id,'handle',a.handle) order by a.handle),'[]') from accounts a where a.id=any(m.contributor_ids)) contributors,
 case when ap.id is not null then json_build_object('id',ap.id,'handle',ap.handle) end as "approvedBy",
 m.version=max(m.version) over (partition by m.document_id) latest,
 case when m.epoch<>i.generation then '恢复后须重新提交核准'
 when m.source_revision<>d.revision then '来源已更新，请提交新版本'
 when c.disabled_at is not null then '登记能力已停用'
 when m.version<max(m.version) filter(where m.approved_at is not null) over(partition by m.document_id) then '已有新核准版' end reason
 from execution_methods m join documents d on d.id=m.document_id join document_revisions r on r.document_id=m.document_id and r.revision=m.source_revision
 join execution_capabilities c on c.id=m.capability_id join accounts u on u.id=m.maintainer_id left join accounts ap on ap.id=m.approved_by cross join installation i
 where m.workspace_id=$1 and d.project_id is not distinct from $2::uuid and not d.private order by m.id desc`,
        [item.workspaceId, item.projectId],
    );
    const scoped = nodes.filter((n) => n.projectId === item.projectId);
    const result: MethodDirectory = {
        canApprove: canManage,
        members,
        methods: [],
        directory: { canManage, capabilities, nodes: scoped },
    };
    if (!rows.length) return result;
    const eligible = new Set(members.map((m) => m.id));
    const facts = await history(client, actorId, item);
    const present = await client.query<{
        node_id: string;
        capabilities: ActionPlan["capability"][];
    }>(
        `select node_id,capabilities from execution_presence p where node_id=any($1::uuid[]) and ${recentPresence}`,
        [scoped.map((n) => n.id)],
    );
    const online = new Map(
        present.rows.map((p) => [p.node_id, p.capabilities]),
    );
    const definitions = new Map(capabilities.map((c) => [c.id, c.definition]));
    for (const { generation, ...method } of rows) {
        const cap = definitions.get(method.capabilityId)!;
        const samples = facts.get(method.id) ?? [];
        const candidates: Recommendation[] = [];
        if (!method.reason) {
            if (!eligible.has(method.maintainer.id))
                method.reason = "维护人已无权访问";
            else if (method.approvedBy) {
                if (!eligible.has(method.approvedBy.id))
                    method.reason = "核准人已无权访问";
            } else if (method.contributors.some((c) => !eligible.has(c.id)))
                method.reason = "贡献者已无权访问，请重新选择贡献者并提交新版";
        }
        const approvable =
            canManage && method.latest && !method.approvedBy && !method.reason;
        if (!method.approvedBy && !method.reason) method.reason = "尚未核准";
        if (!method.reason) {
            const channel = methodChannel(cap);
            const budget = cap.estimateMicros
                ? await budgetReason(client, item, generation, cap)
                : null;
            if (channel === "hosted" || channel === "model") {
                // Internal gateway execution can contribute real historical
                // costs without implying a user-facing launch path exists.
                if (channel === "model") method.reason = modelMaintenance;
                for (const executor of ["omp", "codex"] as const)
                    if (cap.executors.includes(executor))
                        candidates.push(
                            evidence(
                                samples,
                                null,
                                executor,
                                false,
                                channel === "model"
                                    ? modelMaintenance +
                                          (budget ? "；" + budget : "")
                                    : (budget ??
                                          "须核对模型、委托上限与检出授权"),
                            ),
                        );
            } else if (channel) {
                const matches = (ref: ActionPlan["capability"]) =>
                    ref.key === cap.key && ref.version === cap.version;
                for (const n of scoped) {
                    const active = !!online.get(n.id)?.some(matches);
                    const reason = n.disabled
                        ? "凭据失效或已撤销"
                        : !cap.executors.includes(n.kind) ||
                            !n.capabilities.some(matches)
                          ? "未授权此能力版本"
                          : !active
                            ? "近 90 秒未拉取此能力"
                            : channel === "unbound-tool"
                              ? (budget ? budget + "；" : "") + unboundTool
                              : budget;
                    candidates.push(
                        evidence(samples, n.id, n.kind, active, reason),
                    );
                }
            }
        }
        result.methods.push({
            ...method,
            approvable,
            feedback: samples.flatMap((s) => (s.feedback ? [s.feedback] : [])),
            candidates: candidates.sort(compareCandidates),
        });
    }
    return result;
}

// A preview is not a grant. Take the same locks as control() and use the
// very same attempt, scope, permission and settlement policy without queueing.
export async function replacements(
    client: PoolClient,
    actorId: string,
    itemId: string,
    runId: string,
    revision: number,
) {
    const item = await getItem(client, actorId, itemId, true);
    if (item.ownerId !== actorId) notFound();
    const { action, run } = await load(client, runId);
    if (action.itemId !== itemId || !action.plan.method || action.plan.model)
        notFound();
    await materials(client, actorId, item, action.plan, true, false, true);
    if (run.revision !== revision) stale();
    const value = await methods(client, actorId, itemId);
    const method =
        value.methods.find((m) => m.id === action.plan.method!.id) ??
        notFound();
    method.candidates = method.candidates.filter(
        (c) => c.nodeId !== run.nodeId,
    );
    for (const candidate of method.candidates) {
        if (!candidate.online || !candidate.nodeId) continue;
        try {
            await retryTarget(client, item, action, run, {
                nodeId: candidate.nodeId,
                executor: candidate.executor,
            });
            candidate.reason = null;
        } catch (error) {
            if (!(
                error instanceof Rejection &&
                [404, 409, 422].includes(error.status)
            ))
                throw error;
            candidate.reason =
                error.status === 404
                    ? "当前授权不允许交给此执行身份"
                    : error.message;
        }
    }
    method.candidates.sort(compareCandidates);
    return { ...value, methods: [method] };
}

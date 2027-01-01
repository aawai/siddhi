import { z } from "zod";
import { actionPlan, modelRef, type Capability } from "./execution.ts";
import { revision } from "./documents.ts";
import { id } from "./identity.ts";
import { delegationView } from "./delegation.ts";
import { activeRevisionScope, type ItemDetail } from "./items.ts";

export const softwareCapability: Capability = {
    key: "software.patch",
    version: 2,
    name: "托管代码修订",
    inputs: ["git"],
    outputs: ["patch"],
    permissions: ["read", "checkpoint", "git", "model", "submit"],
    prerequisites: [],
    executors: ["omp", "codex"],
    estimateMicros: 0,
    limits: {
        budgetMicros: 0,
        maxSeconds: 900,
        maxCalls: 16,
        maxParallel: 1,
        retries: 2,
    },
    interruptible: true,
    reversible: false,
    checkpoint: "patch",
    unit: "file",
    dependencies: [],
    verification: "独立检出候选提交，验证约定与回归用例",
    preview: "diff",
    metering: "gateway",
    lookup: "manual",
};
export function canHostPatch(cap: Capability) {
    return (
        cap.metering === "gateway" &&
        cap.estimateMicros === 0 &&
        cap.interruptible &&
        cap.inputs.includes("git") &&
        cap.outputs.includes("patch") &&
        cap.checkpoint === "patch" &&
        cap.preview === "diff" &&
        softwareCapability.permissions.every((p) =>
            cap.permissions.includes(p),
        ) &&
        !cap.permissions.includes("tool") &&
        cap.executors.some((e) => e === "omp" || e === "codex") &&
        cap.limits.maxCalls > 0 &&
        cap.limits.maxSeconds >= 30
    );
}
export const hostedOptions = z.strictObject({
    enabled: z.boolean(),
    delegation: delegationView,
    generation: revision,
    executors: z.array(z.enum(["omp", "codex"])),
    models: z.array(
        z.strictObject({
            reference: modelRef,
            name: z.string(),
            displayName: z.string(),
            provider: z.string(),
            origin: z.string(),
            contextTokens: z.int().positive(),
            isDefault: z.boolean(),
        }),
    ),
    writable: z.array(id),
});
export const hostedPlan = actionPlan.extend({
    nodeId: z.null(),
    executor: z.enum(["omp", "codex"]),
    mode: z.int().min(1).max(4),
    control: z.literal("strict"),
    shadow: z.boolean(),
    hosted: actionPlan.shape.hosted.unwrap(),
    model: modelRef,
    materials: z.array(actionPlan.shape.materials.element.options[2]).length(1),
    dependsOn: z.array(z.never()).max(0),
    limits: actionPlan.shape.limits.extend({
        budgetMicros: z.literal(0),
        maxSeconds: z.int().min(30).max(900),
        maxCalls: z.int().min(1).max(16),
        maxParallel: z.literal(1),
        retries: z.int().min(0).max(2),
    }),
});
export type HostedPlan = z.infer<typeof hostedPlan>;
export type HostedOptions = z.infer<typeof hostedOptions>;

export const modes = [
    "人工",
    "辅助建议",
    "限定协作",
    "按方案修订",
    "目标委托",
] as const;
export type FileCheck = {
    conditionId: string;
    conditionRevision: number;
    path: string;
    includes: string[];
    excludes: string[];
};

export const agendaLimit = 8000;

// Only explicit literal rules are sent. The agreement, decision text and
// private discussion are not model input. Resolve the same rules on the server.
export function delegationReview(
    item: ItemDetail,
    plan: Pick<HostedPlan, "mode" | "paths" | "hosted" | "agreementId">,
): { problem: string } | { checks: FileCheck[] } {
    if (plan.mode < 3) return { checks: [] };
    if (plan.mode === 4 && activeRevisionScope(item))
        return { problem: "局部修订不可自动采纳代码，请先核对修订范围。" };
    const agreement = item.agreements.find(
        (a) =>
            a.id === plan.agreementId &&
            a.id === item.agreementId &&
            a.status === "active",
    );
    if (!agreement) return { problem: "请先确认交付约定。" };
    const { snapshot, conditions } = agreement;
    const files = new Set(plan.paths.allow);
    if (
        files.size !== plan.paths.allow.length ||
        plan.paths.allow.some(
            (p) =>
                p.endsWith("/") ||
                plan.paths.deny.some(
                    (d) => d === p || (d.endsWith("/") && p.startsWith(d)),
                ),
        )
    )
        return {
            problem:
                "自动修订须逐个列出确切可写文件，不能有目录、重复或受限路径。",
        };
    if (
        plan.mode === 4 &&
        plan.paths.allow.some((p) => / \|(?: |$)/u.test(p) || p.trim() !== p)
    )
        return {
            problem:
                "工作清单的文件名不能包含分隔符或首尾空白，请拆分委托或改用其他模式。",
        };
    // L4 requires one line per path: "path | x", with a nonempty description.
    if (
        plan.mode === 4 &&
        plan.paths.allow.reduce((size, path) => size + path.length + 5, -1) >
            agendaLimit
    )
        return { problem: "文件名与必要说明超出工作清单上限，请拆分委托。" };
    const checks: FileCheck[] = [];
    for (const c of conditions) {
        if (
            !c.match ||
            (c.category && c.category !== "quality") ||
            !files.has(c.match.path)
        )
            return {
                problem:
                    "L3 / L4 要求每条条件都有明确的文件文字规则，且限本次可改文件。其他情况请用 L1 或 L2。",
            };
        checks.push({
            conditionId: c.id,
            conditionRevision: c.revision,
            ...c.match,
        });
    }
    if (
        !checks.length ||
        [...files].some((p) => !checks.some((c) => c.path === p))
    )
        return { problem: "每个可改文件都需要一条已确认的文字规则。" };
    if (JSON.stringify(checks).length > 16000)
        return { problem: "文字规则过长，请拆分小范围修订。" };
    if (plan.mode === 4) {
        if (
            item.ownerId !== item.assigneeId ||
            item.candidateId ||
            snapshot.endpoint !== "candidate" ||
            snapshot.verifierId
        )
            return {
                problem:
                    "目标委托只可由负责人本人执行，且无现有候选、独立验证人或发布要求。",
            };
        const remaining = new Set(snapshot.decisionIds);
        for (const b of plan.hosted.bindings ?? [])
            if (
                !remaining.delete(b.decisionId) ||
                !checks.some((c) => c.conditionId === b.conditionId)
            )
                return { problem: "决定与文字规则的对应关系不符。" };
        if (remaining.size)
            return { problem: "请逐条指定每个决定对应的检查条件。" };
    }
    return { checks };
}

export function modelChecks(checks: FileCheck[]) {
    return checks.map(({ path, includes, excludes }) => ({
        path,
        includes,
        excludes,
    }));
}

import type {
    ActionPlan,
    Capability,
    PathScope,
} from "../../shared/execution.ts";
import { invalid, Rejection } from "../write.ts";

export function stale(): never {
    throw new Rejection(
        409,
        "EXECUTION_STALE",
        "执行版本、代次或事件顺序已改变，请核对原回执及当前状态",
    );
}
function contains(rule: string, path: string) {
    return rule === path || (rule.endsWith("/") && path.startsWith(rule));
}
export function intersects(a: PathScope, b: PathScope) {
    // A text-only action reserves the undivided item, not an empty file set.
    if (!a.allow.length || !b.allow.length) return true;
    for (const left of a.allow)
        for (const right of b.allow) {
            const common = contains(left, right)
                ? right
                : contains(right, left)
                  ? left
                  : null;
            if (
                common &&
                !a.deny.some((d) => contains(d, common)) &&
                !b.deny.some((d) => contains(d, common))
            )
                return true;
        }
    return false;
}
export function checkDelegation(
    plan: ActionPlan,
    cap: Capability,
    hosted = false,
) {
    const tool = cap.permissions.includes("tool");
    if (hosted) {
        if (
            !plan.nodeId ||
            !plan.model ||
            !["omp", "codex"].includes(plan.executor) ||
            plan.control !== "strict" ||
            !cap.permissions.includes("model") ||
            tool ||
            cap.metering !== "gateway" ||
            !cap.interruptible ||
            !plan.limits.maxCalls
        )
            invalid("站内模型须限定隔离身份、调用次数和受控出口");
        if (
            plan.mode < 1 ||
            plan.mode > 4 ||
            (!plan.hosted && (plan.mode !== 1 || plan.shadow))
        )
            invalid("只有隔离的代码修订可使用协作或更高委托模式");
        if (plan.hosted) {
            if (
                plan.limits.budgetMicros ||
                plan.limits.maxParallel !== 1 ||
                (plan.mode < 3 && plan.limits.retries) ||
                plan.limits.retries > 2 ||
                (plan.mode !== 4 && plan.hosted.bindings) ||
                (plan.mode >= 2 &&
                    (plan.hosted.delivery !== "patch" || !plan.modeToken)) ||
                (plan.mode >= 3 &&
                    plan.paths.allow.some((p) => p.endsWith("/"))) ||
                (plan.shadow && plan.mode !== 2)
            )
                invalid(
                    "影子仅限 L2；协作只交本地差异，自动修正限 L3 / L4 明确文件和本次额度",
                );
        }
        // Standard model APIs do not prove idempotent order lookup. Paid
        // work is attended, one approved request and no automatic retry.
        if (
            plan.limits.budgetMicros &&
            (plan.limits.maxCalls !== 1 || plan.limits.retries !== 0)
        )
            invalid("上游不可按单查询，付费生成须逐次审批且禁止自动重试");
    } else if (
        plan.hosted ||
        plan.mode !== 0 ||
        plan.modeToken ||
        plan.control !== "manual" ||
        plan.model ||
        plan.shadow ||
        cap.permissions.includes("model") ||
        !plan.nodeId ||
        (plan.executor !== "node" && plan.executor !== "external")
    )
        invalid("非托管执行只允许明确指定、不调用模型的身份");
    if (tool) {
        if (
            cap.metering !== "gateway" ||
            cap.lookup !== "byOperation" ||
            !plan.limits.maxCalls ||
            cap.estimateMicros > plan.limits.budgetMicros
        )
            invalid("工具操作须可逐次计量、按原单核对，并明确调用及费用上限");
    } else if (
        !hosted &&
        (cap.metering !== "free" ||
            plan.limits.budgetMicros ||
            plan.limits.maxCalls)
    ) {
        invalid("普通节点不得预留调用次数或支出");
    }
    const { permissions } = cap;
    if (!cap.executors.includes(plan.executor) || !permissions.includes("read"))
        invalid("能力不支持此执行方式");
    for (const key of Object.keys(
        plan.limits,
    ) as (keyof ActionPlan["limits"])[])
        if (plan.limits[key] > cap.limits[key]) invalid("不得超出能力上限");
    if (
        plan.materials.some((m) => m.type === "attachment") &&
        !permissions.includes("files")
    )
        invalid("能力无附件权限");
    if (plan.materials.some((m) => !cap.inputs.includes(m.type)))
        invalid("所选材料与能力声明的输入不符");
    const git = plan.materials.filter((m) => m.type === "git");
    if (cap.preview === "diff" && (!git.length || !plan.paths.allow.length))
        invalid("补丁交付必须明确 Git 输入和可修改的路径");
    if (
        (git.length && !permissions.includes("git")) ||
        git.length > 1 ||
        (!git.length && (plan.paths.allow.length || plan.paths.deny.length))
    )
        invalid("路径范围须绑定唯一获准的 Git 输入");
    if (
        new Set(plan.dependsOn).size !== plan.dependsOn.length ||
        new Set(plan.materials.map((m) => m.id)).size !== plan.materials.length
    )
        invalid("依赖或材料重复");
}
export function restrictPaths(paths: PathScope, base: PathScope) {
    if (
        paths.allow.some((p) => !base.allow.some((b) => contains(b, p))) ||
        base.deny.some(
            (d) =>
                paths.allow.some((p) => contains(p, d) || contains(d, p)) &&
                !paths.deny.some((p) => contains(p, d)),
        )
    )
        invalid("行动路径超出检出授权");
}

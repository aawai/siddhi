import { z } from "zod";
import { actionPlan, modelRef, type Capability } from "./execution.ts";
import { revision } from "./documents.ts";
import { id } from "./identity.ts";

export const softwareCapability: Capability = {
    key: "software.patch",
    version: 1,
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
        retries: 0,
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
    mode: z.literal(1),
    control: z.literal("strict"),
    shadow: z.literal(false),
    hosted: actionPlan.shape.hosted.unwrap(),
    model: modelRef,
    materials: z.array(actionPlan.shape.materials.element.options[2]).length(1),
    dependsOn: z.array(z.never()).max(0),
    limits: actionPlan.shape.limits.extend({
        budgetMicros: z.literal(0),
        maxSeconds: z.int().min(30).max(900),
        maxCalls: z.int().min(1).max(16),
        maxParallel: z.literal(1),
        retries: z.literal(0),
    }),
});
export type HostedPlan = z.infer<typeof hostedPlan>;
export type HostedOptions = z.infer<typeof hostedOptions>;

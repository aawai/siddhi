import { z } from "zod";
import { operation, revision } from "./documents.ts";
import { id, identity, name } from "./identity.ts";
import { studioCapability } from "./studio.ts";
import { canHostPatch } from "./hosted.ts";
import { executionDirectory, type Capability } from "./execution.ts";

export const modelMaintenance =
    "非补丁模型方法仅供维护，当前没有可用的派发入口";

export function methodChannel(cap: Capability) {
    if (
        cap.key === studioCapability.key ||
        !cap.permissions.includes("read") ||
        !cap.permissions.includes("submit")
    )
        return null;
    if (canHostPatch(cap)) return "hosted";
    if (cap.permissions.includes("model"))
        return cap.metering === "gateway" &&
            cap.interruptible &&
            !cap.permissions.includes("tool") &&
            cap.limits.maxCalls > 0 &&
            cap.executors.some((e) => e === "omp" || e === "codex")
            ? "model"
            : null;
    if (!cap.executors.some((e) => e === "external" || e === "node"))
        return null;
    if (cap.permissions.includes("tool"))
        return cap.lookup === "byOperation" &&
            cap.metering === "gateway" &&
            cap.limits.maxCalls > 0
            ? "unbound-tool"
            : null;
    return cap.metering === "free" ? "free" : null;
}

const content = z.strictObject({
    documentId: id,
    sourceRevision: revision,
    version: revision,
    capabilityId: id,
    scope: z.string().trim().min(1).max(500),
    instructions: z.string().trim().min(1).max(6000),
});
export const proposeMethod = operation.extend({
    ...content.shape,
    contributorIds: id
        .array()
        .max(50)
        .refine((ids) => new Set(ids).size === ids.length, "贡献者重复"),
});
export const approveMethod = operation.extend({
    methodId: id,
    version: revision,
});
const feedback = z.strictObject({
    runId: id,
    verdict: z.enum(["useful", "rework"]),
    evidence: z.string().trim().min(1).max(2000),
});
export const reviewMethod = operation.extend({ ...feedback.shape, revision });
const candidate = z.strictObject({
    nodeId: id.nullable(),
    executor: z.enum(["node", "external", "omp", "codex"]),
    reason: z.string().nullable(),
    online: z.boolean(),
    useful: z.int().nonnegative(),
    rework: z.int().nonnegative(),
    failed: z.int().nonnegative(),
    negativeAttempts: z.int().nonnegative(),
    settledMicros: z.int().nonnegative().nullable(),
    settlements: z.int().nonnegative(),
});
export const replacementRequest = z.strictObject({ runId: id, revision });
export const methodDirectory = z.strictObject({
    canApprove: z.boolean(),
    members: identity.array(),
    directory: executionDirectory,
    methods: content
        .extend({
            id,
            title: name,
            maintainer: identity,
            contributors: identity.array(),
            approvedBy: identity.nullable(),
            latest: z.boolean(),
            approvable: z.boolean(),
            reason: z.string().nullable(),
            feedback: feedback.extend({ actor: identity }).array(),
            candidates: candidate.array(),
        })
        .array(),
});
export type MethodDraft = z.infer<typeof proposeMethod>;
export type MethodApproval = z.infer<typeof approveMethod>;
export type MethodReview = z.infer<typeof reviewMethod>;
export type MethodDirectory = z.infer<typeof methodDirectory>;
export type Method = MethodDirectory["methods"][number];
export type Recommendation = Method["candidates"][number];

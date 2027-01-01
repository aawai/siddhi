import { z } from "zod";
import { digest, operation, revision } from "./documents.ts";
import { id } from "./identity.ts";

// All money values are integral millionths of a single configured currency.
// A zero limit means no paid request, never unlimited.
export const micros = z.int().min(0).max(1_000_000_000_000);
export const executor = z.enum(["human", "omp", "codex", "node", "external"]);
export const control = z.enum(["manual", "strict", "limited"]);
const key = z
    .string()
    .regex(/^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/)
    .max(100);
const label = z.string().trim().min(1).max(300);
const text = z.string().trim().min(1).max(10000);
export const capabilityRef = z.strictObject({ key, version: revision });
export const limits = z.strictObject({
    budgetMicros: micros,
    maxCalls: z.int().min(0).max(1000),
    maxSeconds: z.int().min(1).max(86400),
    maxParallel: z.int().min(1).max(16),
    retries: z.int().min(0).max(5),
});
export const capability = capabilityRef
    .extend({
        name: label,
        inputs: z.array(key).min(1).max(50),
        outputs: z.array(key).min(1).max(50),
        permissions: z
            .array(
                z.enum([
                    "read",
                    "checkpoint",
                    "submit",
                    "model",
                    "git",
                    "files",
                    "tool",
                ]),
            )
            .min(1)
            .max(7),
        prerequisites: z.array(label).max(50),
        executors: z.array(executor).min(1).max(5),
        estimateMicros: micros,
        limits,
        interruptible: z.boolean(),
        reversible: z.boolean(),
        checkpoint: z.enum(["none", "snapshot", "patch", "file"]),
        unit: key,
        dependencies: z.array(key).max(50),
        verification: text,
        preview: z.enum(["text", "diff", "image", "video", "attachment"]),
        metering: z.enum(["free", "gateway", "uncontrolled"]),
        lookup: z.enum(["byOperation", "manual"]),
    })
    .refine(
        (v) =>
            v.estimateMicros <= v.limits.budgetMicros &&
            (v.metering !== "free" || v.limits.budgetMicros === 0),
        "估价不得超过上限，免费能力不得计费",
    );

export const actionState = z.enum([
    "waiting",
    "ready",
    "active",
    "submitted",
    "failed",
    "stopping",
    "stopped",
    "review",
]);
export const runState = z.enum([
    "queued",
    "claimed",
    "running",
    "waiting",
    "submitted",
    "failed",
    "stopping",
    "stopped",
    "review",
]);
export const mode = z.int().min(0).max(4);
export const materialRef = z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("document"), id, revision, digest }),
    z.strictObject({ type: z.literal("attachment"), id, digest }),
    z.strictObject({ type: z.literal("git"), id, digest }),
    z.strictObject({ type: z.literal("candidate"), id, digest }),
]);
export const modelRef = z.strictObject({
    providerId: id,
    providerRevision: revision,
    modelId: id,
    modelRevision: revision,
});
export const pathRule = z
    .string()
    .min(1)
    .max(1024)
    .regex(/^(?!\/)(?!.*(?:^|\/)\.{1,2}(?:\/|$))(?!.*\/\/)[^\\\p{Cc}*?]+$/u);
export const pathScope = z.strictObject({
    allow: z.array(pathRule).max(100),
    deny: z.array(pathRule).max(100),
});
export const actionPlan = operation.extend({
    revision,
    agreementId: id,
    capability: capabilityRef,
    title: label,
    task: text,
    dependsOn: z.array(id).max(100),
    materials: z.array(materialRef).max(100),
    executor,
    nodeId: id.nullable(),
    mode,
    control,
    shadow: z.boolean(),
    model: modelRef.nullable(),
    limits,
    paths: pathScope,
    stop: text,
});
export const lease = z.strictObject({
    itemId: id,
    agreementId: id,
    actionId: id,
    runId: id,
    generation: revision,
    authGeneration: revision,
});
export const claim = operation.extend({ actionId: id });
export const checkpoint = z.strictObject({
    progress: text,
    blockers: z.string().max(10000),
    next: text,
    patch: z.string().max(524288).optional(),
    attachmentIds: z.array(id).max(100).optional(),
});
const note = z.strictObject({ body: text });
const eventBase = lease.extend({ eventId: id, sequence: revision });
export const runEvent = z.discriminatedUnion("type", [
    eventBase.extend({ type: z.literal("heartbeat") }),
    eventBase.extend({ type: z.literal("progress"), ...checkpoint.shape }),
    eventBase.extend({ type: z.literal("ask"), ...note.shape }),
    eventBase.extend({ type: z.literal("continue") }),
    eventBase.extend({
        type: z.literal("submit"),
        body: z.string().trim().min(1).max(100000),
        attachmentIds: z.array(id).max(100),
        gitRevisionId: id.optional(),
        implementations: z
            .array(
                z.strictObject({
                    decisionId: id,
                    change: text,
                    evidence: text,
                }),
            )
            .max(100),
    }),
    eventBase.extend({ type: z.literal("fail"), ...note.shape }),
    eventBase.extend({ type: z.literal("stopped"), ...note.shape }),
]);
export const runCommand = operation.extend({
    revision,
    type: z.enum([
        "answer",
        "pause",
        "takeback",
        "reconcile",
        "retry",
        "reassign",
    ]),
    reason: text,
    nodeId: id.optional(),
    executor: executor.optional(),
    result: z.enum(["stopped", "review"]).optional(),
});
export const executorGrant = operation.extend({
    name: label,
    projectId: id.nullable(),
    kind: z.enum(["external", "node"]),
    capabilities: z.array(capabilityRef).min(1).max(50),
    expiresAt: z.iso.datetime({ offset: true }),
});
export const actorQuery = z.strictObject({
    runId: id,
    after: z.int().nonnegative().optional(),
});
export const nodePoll = z.strictObject({
    capabilities: z.array(capabilityRef).max(50),
    active: z.array(lease).max(16),
});
export const restrictedTools = {
    list_actions: z.strictObject({}),
    claim_action: claim,
    get_run: actorQuery,
    send_event: runEvent,
    cancel_run: lease.extend({ operationId: id, reason: text }),
    get_receipt: z.strictObject({ eventId: id }),
};
export function executionSchemas() {
    return Object.fromEntries(
        Object.entries({
            capability,
            actionPlan,
            runCommand,
            executorGrant,
            nodePoll,
            ...restrictedTools,
        }).map(([name, schema]) => [
            name,
            z.toJSONSchema(schema, { io: "input" }),
        ]),
    );
}
export type Capability = z.infer<typeof capability>;
export type ActionPlan = z.infer<typeof actionPlan>;
export type RunEvent = z.infer<typeof runEvent>;
export type RunCommand = z.infer<typeof runCommand>;
export type Lease = z.infer<typeof lease>;
export type RunState = z.infer<typeof runState>;
export type Checkpoint = z.infer<typeof checkpoint>;
export type MaterialRef = z.infer<typeof materialRef>;
export type PathScope = z.infer<typeof pathScope>;
export type ModelRef = z.infer<typeof modelRef>;

import { z } from "zod";
import { digest, operation, revision } from "./documents.ts";
import { id } from "./identity.ts";
import { lease, micros, modelRef } from "./execution.ts";

export const highImpact = z.enum([
    "model",
    "push",
    "pull_request",
    "merge",
    "deploy",
    "paid_tool",
    "publish",
]);
export const approvalBounds = lease.extend({
    action: highImpact,
    target: z.string().trim().min(1).max(2048),
    version: digest,
    params: digest,
    maxMicros: micros,
    expiresAt: z.iso.datetime({ offset: true }),
});
export const approvalDecision = operation.extend({
    approvalId: id,
    bounds: approvalBounds,
    allow: z.boolean(),
    reason: z.string().trim().min(1).max(2000),
});
export const budgetChange = operation.extend({
    projectId: id.nullable(),
    revision: z.int32().nonnegative(),
    limitMicros: micros,
});
export const orderState = z.enum([
    "reserved",
    "sent",
    "unknown",
    "settled",
    "released",
]);
export const orderIntent = operation.extend({
    ...lease.shape,
    kind: z.enum(["model", "tool"]),
    providerId: id,
    model: modelRef.nullable(),
    estimateMicros: micros,
    requestDigest: digest,
    approvalId: id.nullable(),
});
export const resolution = operation.extend({
    orderId: id,
    revision,
    resolution: z.enum(["settled", "released"]),
    actualMicros: micros,
    proof: z.string().trim().min(1).max(4096),
});
export const journalRecord = z.strictObject({
    version: z.literal(1),
    installationId: id,
    epoch: revision,
    sequence: z.int().positive(),
    at: z.iso.datetime(),
    workspaceId: id,
    projectId: id.nullable(),
    orderId: id,
    operationId: id,
    runId: id,
    authGeneration: revision,
    state: orderState,
    reservedMicros: micros,
    actualMicros: micros.nullable(),
    requestDigest: digest,
    previous: digest,
    checksum: digest,
});
export const gatewayGrant = lease.extend({
    model: modelRef,
    expiresAt: z.iso.datetime(),
    maxOutputTokens: z.int().positive(),
    maxMicros: micros,
});
export type ApprovalBounds = z.infer<typeof approvalBounds>;
export type OrderIntent = z.infer<typeof orderIntent>;
export type JournalRecord = z.infer<typeof journalRecord>;
export type GatewayGrant = z.infer<typeof gatewayGrant>;

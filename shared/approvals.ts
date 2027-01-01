import { z } from "zod";
import { digest, operation, revision } from "./documents.ts";
import { micros } from "./execution.ts";
import { refName } from "./git.ts";
import { commitSha } from "./git-reference.ts";
import { id } from "./identity.ts";
import { approvalBounds, type approvalDecision } from "./metering.ts";

const git = z.strictObject({ revisionId: id, commit: commitSha, ref: refName });
const parameters = z.discriminatedUnion("action", [
    git.extend({ action: z.literal("push") }),
    git.extend({
        action: z.literal("pull_request"),
        base: refName,
        title: z
            .string()
            .trim()
            .min(1)
            .max(250)
            .regex(/^[^\p{Cc}\p{Cf}]+$/u),
    }),
    z.strictObject({ action: z.literal("model") }),
    z.strictObject({
        action: z.literal("paid_tool"),
        quoteMicros: micros,
        parametersDigest: digest,
    }),
]);
export const approvalRequest = operation.extend({
    bounds: approvalBounds,
    parameters,
});
const approval = z.strictObject({
    id,
    revision,
    actorId: id,
    description: z.string(),
    bounds: approvalBounds,
    state: z.enum([
        "pending",
        "approved",
        "denied",
        "consumed",
        "expired",
        "stale",
    ]),
    reason: z.string().nullable(),
    decidedBy: id.nullable(),
    createdAt: z.string(),
    decidedAt: z.string().nullable(),
    consumedAt: z.string().nullable(),
});
export const approvalList = z.strictObject({
    canDecide: z.boolean(),
    approvals: approval.array(),
});
export type Approval = z.infer<typeof approval>;
export type ApprovalRequest = z.infer<typeof approvalRequest>;
export type ApprovalDecision = z.infer<typeof approvalDecision>;

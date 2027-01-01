import { z } from "zod";
import { id } from "./identity.ts";
import { templateRef } from "./knowledge.ts";
import { gitReference } from "./git-reference.ts";
import { pathRule } from "./path.ts";
import { operation, scope, revision, source, digest } from "./documents.ts";
export const text = z.string().trim().min(1).max(100000);
export const title = z.string().trim().min(1).max(300);
const question = z.strictObject({
    body: text,
    respondentId: id,
    blocking: z.boolean(),
});
export const createItem = operation.extend({
    ...scope.shape,
    title,
    description: z.string().trim().max(100000).default(""),
    source: source.optional(),
    question: question.optional(),
});
export const itemStatus = z.enum([
    "pending",
    "working",
    "review",
    "done",
    "cancelled",
]);
export const itemSummary = scope.extend({
    id,
    title,
    ownerId: id,
    assigneeId: id.nullable(),
    kind: z.enum(["quick", "standard"]),
    status: itemStatus,
    revision,
    updatedAt: z.string(),
});
const criterion = z
    .string()
    .max(1024)
    .refine((s) => !!s.trim());
const match = z
    .strictObject({
        path: pathRule.refine(
            (path) =>
                !!path.trim() &&
                !path.endsWith("/") &&
                !/(?:^|\/)\.git(?:\/|$)/i.test(path),
        ),
        includes: criterion.array().max(32),
        excludes: criterion.array().max(32),
    })
    .refine((m) => m.includes.length + m.excludes.length > 0);
export const conditionInput = z
    .strictObject({
        id: id.optional(),
        clauseIds: z.array(id).max(100).optional(),
        body: text,
        required: z.boolean(),
        category: z
            .enum(["quality", "permission", "isolation", "budget"])
            .optional(),
        riskOwnerId: id.optional(),
        match: match.optional(),
    })
    .refine(
        (c) =>
            !c.riskOwnerId ||
            (c.required && c.category === "quality" && !c.match),
        "只有非机器核对的必需质量条件可以指定风险承担人",
    );
const condition = conditionInput.safeExtend({ id, revision });
const endpoint = z.enum(["candidate", "publish"]);
const coSigners = {
    verifierId: id.optional(),
    publishTarget: title.optional(),
    signerIds: z.array(id).max(49).optional(),
    independent: z.boolean().optional(),
};
export const proposal = z.strictObject({
    template: templateRef.optional(),
    ...coSigners,
    endpoint: endpoint.optional(),
    sourceRevision: revision.nullable(),
    assigneeId: id,
    scope: z.string().trim().max(10000),
    exclusions: z.string().trim().max(10000),
    preserve: z.string().trim().max(10000),
    conditions: z
        .array(conditionInput)
        .min(1)
        .max(100)
        .refine((values) => values.some((c) => c.required), "至少一条必需条件"),
    acceptorId: id,
});
export const baseline = z.strictObject({
    roundId: id,
    agreementId: id,
    candidateId: id,
    evidence: z
        .array(
            z.strictObject({
                id,
                conditionId: id,
                conditionRevision: revision,
                exceptionId: id.optional(),
            }),
        )
        .max(100),
});
export const candidateSource = z.discriminatedUnion("kind", [
    z.strictObject({
        kind: z.literal("document"),
        documentId: id,
        revision,
        digest,
    }),
    z.strictObject({
        kind: z.literal("link"),
        url: z
            .url({ protocol: /^https?$/ })
            .max(2048)
            .refine((value) => {
                const parsed = URL.parse(value);
                return !!parsed && !parsed.username && !parsed.password;
            }),
        version: z.string().trim().max(300),
    }),
]);
const materials = {
    attachmentIds: z.array(id).max(100).optional(),
    sources: z.array(candidateSource).max(100).optional(),
};
export const implementation = z.strictObject({
    decisionId: id,
    change: text,
    evidence: text,
});
const exception = z.strictObject({
    candidateId: id,
    conditionId: id,
    conditionRevision: revision,
    evidenceId: id,
    reason: text,
    followUp: text,
    expiresAt: z.iso.datetime(),
});
const release = { candidateId: id, target: title, digest };
const approval = z.strictObject({
    ...release,
    roundId: id,
    expiresAt: z.iso.datetime(),
});
const publicationReceipt = z.strictObject({
    identifier: title,
    evidence: text,
    outcome: z.enum(["success", "failed", "unknown"]),
});
const provenance = { authorId: id, createdAt: z.string() };
const lineRange = z
    .strictObject({
        first: z.int().min(1).max(100000),
        last: z.int().min(1).max(100000),
    })
    .refine(({ first, last }) => first <= last, "结束行不能早于起始行");
const revisionScope = z.strictObject({
    id,
    agreementId: id,
    sourceId: id,
    range: lineRange.nullable(),
    reason: text,
    ...provenance,
});
const command = operation.extend({ revision });
export const itemCommand = z.discriminatedUnion("type", [
    command.extend({ type: z.literal("expand") }),
    command.extend({ type: z.literal("start") }),
    command.extend({ type: z.literal("assign"), assigneeId: id }),
    command.extend({ type: z.literal("reselect"), source }),
    command.extend({ type: z.literal("ask"), ...question.shape }),
    command.extend({ type: z.literal("answer"), questionId: id, body: text }),
    command.extend({
        type: z.literal("decide"),
        questionId: id,
        predecessorId: id.nullable(),
        sourceRevision: revision.nullable(),
        body: text,
    }),
    command.extend({ type: z.literal("propose"), ...proposal.shape }),
    command.extend({ type: z.literal("requestConfirmation"), agreementId: id }),
    command.extend({ type: z.literal("activate"), agreementId: id }),
    command.extend({
        type: z.literal("submit"),
        ...materials,
        revisionScopeId: id.optional(),
        gitRevisionId: id.optional(),
        body: text,
        agreementId: id.optional(),
        implementations: z.array(implementation).optional(),
    }),
    command.extend({ type: z.literal("abandon"), candidateId: id }),
    command.extend({
        type: z.literal("restoreCandidate"),
        candidateId: id,
        agreementId: id,
    }),
    command.extend({ type: z.literal("approveException"), ...exception.shape }),
    command.extend({ type: z.literal("approvePublish"), ...approval.shape }),
    command.extend({
        type: z.literal("recordPublish"),
        approvalId: id,
        ...release,
        ...publicationReceipt.shape,
        reconcile: z.boolean().optional(),
    }),
    command.extend({
        type: z.literal("verify"),
        dependencyDigest: digest.optional(),
        candidateId: id,
        conditionId: id,
        conditionRevision: revision,
        verdict: z.enum(["pass", "fail"]),
        body: text,
    }),
    command.extend({ type: z.literal("requestReview"), candidateId: id }),
    command.extend({ type: z.literal("accept"), baseline }),
    command.extend({
        type: z.literal("return"),
        baseline,
        reason: text,
        range: lineRange.optional(),
    }),
    command.extend({
        type: z.literal("expandRevision"),
        revisionScopeId: id,
        range: lineRange.nullable(),
        reason: text,
    }),
    command.extend({ type: z.literal("cancel") }),
    command.extend({ type: z.literal("restore") }),
    command.extend({
        type: z.literal("reopen"),
        correction: z
            .strictObject({ sourceId: id, range: lineRange, reason: text })
            .optional(),
    }),
]);
const record = z.strictObject({
    id,
    authorId: id,
    body: text,
    createdAt: z.string(),
});
const decision = record.extend({
    predecessorId: id.nullable(),
    sourceRevision: revision.nullable(),
});
const discussion = question.extend({
    id,
    sourceRevision: revision.nullable(),
    authorId: id,
    createdAt: z.string(),
    answers: z.array(
        record.extend({
            sourceRevision: revision.nullable(),
            itemRevision: revision.nullable(),
        }),
    ),
    decisions: z.array(decision),
});
export const agreementSnapshot = z.strictObject({
    ...coSigners,
    goal: title,
    description: z.string(),
    scope: z.string(),
    exclusions: z.string(),
    preserve: z.string(),
    sourceRevision: revision.nullable(),
    decisionIds: z.array(id),
    endpoint,
    assigneeId: id,
});
const agreement = z.strictObject({
    id,
    authorId: id,
    version: revision,
    status: z.enum(["draft", "pending", "active", "superseded"]),
    revoked: z.boolean(),
    snapshot: agreementSnapshot,
    conditions: z.array(condition),
    acceptorId: id,
    createdAt: z.string(),
});
const candidate = record.extend({
    ...materials,
    restoredFrom: id.nullable(),
    revisionScopeId: id.nullable(),
    git: gitReference.nullish(),
    implementations: z.array(implementation),
    agreementId: id,
    version: revision,
    parentId: id.nullable(),
    digest,
    status: z.enum([
        "submitted",
        "review",
        "returned",
        "accepted",
        "abandoned",
    ]),
});
const evidence = record.extend({
    delegatedRunId: id.nullish(),
    itemRevision: revision.nullable(),
    candidateId: id,
    conditionId: id,
    conditionRevision: revision,
    verdict: z.enum(["pass", "fail", "review"]),
});
const signature = z.strictObject({
    signerId: id,
    verdict: z.enum(["accepted", "returned"]),
    reason: z.string(),
    createdAt: z.string(),
});
const round = baseline.extend({
    status: z.enum(["pending", "signed", "returned", "invalidated"]),
    signatures: z.array(signature),
});
const history = z.strictObject({
    id,
    actorId: id,
    command: z.string(),
    createdAt: z.string(),
});
export const itemDetail = itemSummary.extend({
    description: z.string(),
    source: source.nullable(),
    sourceHistory: z.array(source),
    locatedSource: source.nullable(),
    sourceStatus: z.enum([
        "none",
        "current",
        "moved",
        "ambiguous",
        "removed",
        "hidden",
        "changed",
    ]),
    agreementId: id.nullable(),
    candidateId: id.nullable(),
    roundId: id.nullable(),
    acceptedId: id.nullable(),
    deliveredId: id.nullable(),
    publishedId: id.nullable(),
    canPublish: z.boolean(),
    publicationHold: z.boolean(),
    exceptions: exception
        .extend({
            id,
            agreementId: id,
            ...provenance,
            currentGeneration: z.boolean(),
            expiresAt: z.string(),
        })
        .array(),
    publications: approval
        .extend({
            id,
            ...provenance,
            expiresAt: z.string(),
            stale: z.boolean(),
            recovered: z
                .strictObject({
                    receiptId: id,
                    outcome: z.enum(["success", "failed"]),
                    recordedAt: z.string(),
                })
                .nullable(),
            status: z.enum([
                "pending",
                "unknown",
                "success",
                "failed",
                "revoked",
            ]),
            receipts: publicationReceipt
                .extend({ ...provenance, reconciled: z.boolean() })
                .array(),
        })
        .array(),
    questions: z.array(discussion),
    agreements: z.array(agreement),
    candidates: z.array(candidate),
    revisionScopes: z.array(revisionScope),
    evidence: z.array(evidence),
    rounds: z.array(round),
    history: z.array(history),
});
export const receipt = z.strictObject({ id, revision, operationId: id });
export type Receipt = z.infer<typeof receipt>;
export type ItemSummary = z.infer<typeof itemSummary>;
export type ItemDetail = z.infer<typeof itemDetail>;
export function activeRevisionScope(item: ItemDetail) {
    const scope = item.revisionScopes.at(-1);
    if (!scope?.range || scope.agreementId !== item.agreementId) return;
    const source = item.candidates.find((c) => c.id === scope.sourceId)!;
    if (
        item.candidates.some(
            (c) => c.version > source.version && c.status === "accepted",
        )
    )
        return;
    return { ...scope, range: scope.range, source };
}
export type ItemCommand = z.infer<typeof itemCommand>;
export type CreateItem = z.infer<typeof createItem>;
export type Baseline = z.infer<typeof baseline>;
export type Proposal = z.infer<typeof proposal>;
export type AgreementSnapshot = z.infer<typeof agreementSnapshot>;

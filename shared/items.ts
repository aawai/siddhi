import { z } from "zod";
import { id } from "./identity.ts";
import { gitReference } from "./git-reference.ts";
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
export const conditionInput = z.strictObject({
    id: id.optional(),
    clauseIds: z.array(id).max(100).optional(),
    body: text,
    required: z.boolean(),
});
const condition = conditionInput.extend({ id, revision });
const coSigners = {
    signerIds: z.array(id).max(49).optional(),
    independent: z.boolean().optional(),
};
export const proposal = z.strictObject({
    ...coSigners,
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
        gitRevisionId: id.optional(),
        body: text,
        agreementId: id.optional(),
        implementations: z.array(implementation).optional(),
    }),
    command.extend({ type: z.literal("abandon"), candidateId: id }),
    command.extend({
        type: z.literal("verify"),
        candidateId: id,
        conditionId: id,
        conditionRevision: revision,
        verdict: z.enum(["pass", "fail"]),
        body: text,
    }),
    command.extend({ type: z.literal("requestReview"), candidateId: id }),
    command.extend({ type: z.literal("accept"), baseline }),
    command.extend({ type: z.literal("return"), baseline, reason: text }),
    command.extend({ type: z.literal("cancel") }),
    command.extend({ type: z.literal("restore") }),
    command.extend({ type: z.literal("reopen") }),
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
    endpoint: z.literal("candidate"),
    assigneeId: id,
});
const agreement = z.strictObject({
    id,
    authorId: id,
    version: revision,
    status: z.enum(["draft", "pending", "active", "superseded"]),
    snapshot: agreementSnapshot,
    conditions: z.array(condition),
    acceptorId: id,
    createdAt: z.string(),
});
const candidate = record.extend({
    ...materials,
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
    questions: z.array(discussion),
    agreements: z.array(agreement),
    candidates: z.array(candidate),
    evidence: z.array(evidence),
    rounds: z.array(round),
    history: z.array(history),
});
export const receipt = z.strictObject({ id, revision, operationId: id });
export type Receipt = z.infer<typeof receipt>;
export type ItemSummary = z.infer<typeof itemSummary>;
export type ItemDetail = z.infer<typeof itemDetail>;
export type ItemCommand = z.infer<typeof itemCommand>;
export type CreateItem = z.infer<typeof createItem>;
export type Baseline = z.infer<typeof baseline>;
export type Proposal = z.infer<typeof proposal>;
export type AgreementSnapshot = z.infer<typeof agreementSnapshot>;

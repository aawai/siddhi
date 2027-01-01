import { z } from "zod";
import { id } from "./identity.ts";
import { digest, operation, revision } from "./documents.ts";
import { text } from "./items.ts";

export const dependency = operation.extend({
    revision,
    targetId: id,
    relation: z.enum(["requires", "child"]),
    required: z.boolean(),
});
export const clauseSource = z.strictObject({
    documentId: id,
    revision,
    blockId: id,
});
export const reviewScope = z.strictObject({
    itemId: id,
    agreementId: id,
    conditionId: id,
    clauseId: id,
});
export const requestAssessment = operation.extend({
    ...reviewScope.shape,
    oldRevision: revision,
    newRevision: revision,
    reason: text,
});
export const confirmAssessment = operation.extend({
    requestId: id,
    approved: z.boolean(),
    reason: text,
});
export const handoffRequest = operation.extend({
    revision,
    toId: id,
    progress: text,
    blockers: z.string().trim().max(10000),
    next: text,
});
export const handoffRecord = z.strictObject({
    id,
    itemId: id,
    itemRevision: revision,
    fromId: id,
    toId: id,
    issuerId: id,
    agreementId: id.nullable(),
    candidateId: id.nullable(),
    acceptedId: id.nullable(),
    deliveredId: id.nullable().optional(),
    publishedId: id.nullable().optional(),
    progress: text,
    blockers: z.string(),
    next: text,
    createdAt: z.string(),
});
export const notificationCursor = z
    .string()
    .regex(/^(0|[1-9]\d{0,18})$/)
    .refine((value) => value.length < 19 || value <= "9223372036854775807");
export const inboxSignal = z.strictObject({
    epoch: z.string().min(1),
    cursor: notificationCursor,
});
export const searchHit = z.strictObject({
    kind: z.enum(["document", "item", "decision"]),
    id,
    revision,
    blockId: id.nullable(),
    decisionId: id.nullable(),
    title: z.string(),
    excerpt: z.string(),
});
export const legacyEntry = z.strictObject({
    externalId: z.string().trim().min(1).max(300),
    snapshot: z
        .string()
        .max(100000)
        .refine((value) => value.trim().length > 0),
    digest,
    state: z.enum([
        "open",
        "clarified",
        "stale",
        "withdrawn",
        "applied",
        "unverified",
    ]),
    evidence: z.array(z.string().max(10000)).max(100),
});
export const legacySource = z.strictObject({
    source: z.enum(["searcher", "spec-clarify"]),
    sourceRevision: z.string().trim().min(1).max(300),
    externalId: z.string().trim().min(1).max(300),
    entries: z.array(legacyEntry).max(500),
});
export type HandoffRequest = z.infer<typeof handoffRequest>;
export type HandoffRecord = z.infer<typeof handoffRecord>;
export type SearchHit = z.infer<typeof searchHit>;
export type LegacySource = z.infer<typeof legacySource>;

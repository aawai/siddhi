import { z } from "zod";
import { id } from "./identity.ts";
import { operation, revision } from "./documents.ts";
import { clauseSource, reviewScope } from "./team.ts";

const key = z.uuidv7().regex(/^[a-f0-9-]+$/);
export const nominate = operation.extend({
    ...clauseSource.shape,
    documentId: key,
    itemRevision: revision,
});
export const clauseOption = clauseSource.extend({
    id: key,
    title: z.string(),
    body: z.string(),
    deciderId: key,
});
export const clauseOptions = z.array(clauseOption);
const assessment = z.strictObject({
    id: key,
    applicantId: key,
    newRevision: revision,
    reason: z.string(),
    createdAt: z.string(),
    approved: z.boolean().nullable(),
    decisionReason: z.string().nullable(),
    decidedAt: z.string().nullable(),
    before: z.string(),
    after: z.string(),
});
const related = z.strictObject({
    id: key,
    title: z.string(),
    acceptedId: key.nullable(),
});
const trace = z.strictObject({
    agreementId: key,
    conditionId: key,
    candidateIds: z.array(key),
    evidenceIds: z.array(key),
    roundIds: z.array(key),
});
export const clauseImpact = trace.extend({
    ...reviewScope.shape,
    ...clauseOption.omit({ id: true }).shape,
    newRevision: revision,
    after: z.string().nullable(),
    state: z.enum([
        "current",
        "format",
        "review",
        "approved",
        "revise",
        "removed",
    ]),
    canApply: z.boolean(),
    requestId: key.nullable(),
    assessments: z.array(assessment),
    shared: z.array(related),
    downstream: z.array(related),
});
export const impactReport = z.strictObject({
    links: z.array(clauseImpact),
    restricted: z.boolean(),
});
export type ClauseImpact = z.infer<typeof clauseImpact>;
export type ImpactReport = z.infer<typeof impactReport>;
export type ClauseOption = z.infer<typeof clauseOption>;
export type Scope = z.infer<typeof reviewScope>;
export type Trace = z.infer<typeof trace>;
export type Related = z.infer<typeof related>;
export type AuthorId = z.infer<typeof id>;

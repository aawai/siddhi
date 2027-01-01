import { z } from "zod";
import {
    baseDocument,
    digest,
    operation,
    revision,
    source,
} from "./documents.ts";
import { id } from "./identity.ts";

const replacement = z
    .string()
    .max(4096)
    .refine((text) => !/[\r\n\uFFFC]/u.test(text));
export const suggest = operation
    .extend({ source, digest, replacement })
    .refine((row) => row.replacement !== row.source.quote);
const decision = z.enum(["accept", "reject"]);
export const adjudicate = operation.extend({
    ...baseDocument.shape,
    suggestionId: id,
    decision,
});
export const suggestionQuery = z.strictObject({
    view: z.enum(["pending", "closed"]).default("pending"),
    before: id.optional(),
});
export const suggestionPage = z.strictObject({
    canDecide: z.boolean(),
    revision,
    next: id.nullable(),
    rows: z.array(
        z.strictObject({
            id,
            source,
            digest,
            replacement,
            authorId: id,
            createdAt: z.string(),
            decision: decision.nullable(),
            decidedBy: id.nullable(),
            decidedRevision: revision.nullable(),
        }),
    ),
});
export type SuggestionPage = z.infer<typeof suggestionPage>;
export type SuggestionCommand =
    | z.infer<typeof suggest>
    | z.infer<typeof adjudicate>;

const exclusion = z.strictObject({ conditionId: id, targetId: id });
export const selectDependencies = operation.extend({
    revision,
    agreementId: id,
    exclusions: z.array(exclusion).min(1).max(4096),
});
export const recheck = operation.extend({
    revision,
    agreementId: id,
    candidateId: id,
    roundId: id,
});
export const conditionReport = z.strictObject({
    revision,
    agreementId: id.nullable(),
    candidateId: id.nullable(),
    editable: z.boolean(),
    canRecheck: z.boolean(),
    dependencies: z.array(
        z.strictObject({
            id,
            title: z.string(),
            ready: z.boolean(),
            version: revision.nullable(),
        }),
    ),
    checks: z.array(
        z.strictObject({
            conditionId: id,
            excluded: z.array(id),
            dependencyDigest: digest.nullable(),
            state: z.enum([
                "draft",
                "blocked",
                "basis",
                "clause",
                "missing",
                "changed",
                "current",
                "failed",
                "review",
            ]),
        }),
    ),
});
export type ConditionReport = z.infer<typeof conditionReport>;

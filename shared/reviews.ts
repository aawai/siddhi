import { z } from "zod";
import { digest, operation, revision } from "./documents.ts";
import { receipt, text } from "./items.ts";

const resource = z.uuidv7().refine((v) => v === v.toLowerCase());
export const reviewBasis = z.strictObject({
    itemId: resource,
    questionId: resource,
    revision,
    sourceRevision: revision.nullable(),
    sourceDigest: digest.nullable(),
    predecessorId: resource.nullable(),
    digest,
});
export const reviewAction = z.enum([
    "answer",
    "decide",
    "maintain",
    "reopen",
    "conflict",
    "comment",
]);
export const reviewEntry = operation.extend({
    basis: reviewBasis,
    action: reviewAction,
    body: text,
});
export const reviewEnvelope = z.strictObject({
    entries: z.array(z.looseObject(operation.shape)).min(1).max(100),
});
export const reviewResults = z.strictObject({
    results: z.array(
        z.discriminatedUnion("ok", [
            operation.extend({ ok: z.literal(true), receipt }),
            operation.extend({
                ok: z.literal(false),
                code: z.string(),
                message: z.string(),
            }),
        ]),
    ),
});
export const reviewFilter = z.enum([
    "pending",
    "unanswered",
    "answered",
    "attention",
    "decided",
    "all",
]);
export const reviewQuery = z.strictObject({
    projectId: resource.optional(),
    filter: reviewFilter.default("pending"),
    q: z.string().trim().max(200).default(""),
    offset: z.coerce.number().int().min(0).max(2147483647).default(0),
    limit: z.coerce.number().int().min(1).max(100).default(50),
});
const record = z.strictObject({
    id: resource,
    body: z.string(),
    authorId: resource,
    createdAt: z.string(),
    sourceRevision: revision.nullable(),
});
export const reviewRow = z.strictObject({
    basis: reviewBasis,
    title: z.string(),
    projectId: resource.nullable(),
    ownerId: resource,
    respondentId: resource,
    question: z.string(),
    blocking: z.boolean(),
    externalId: z.string().nullable(),
    importedState: z.string().nullable(),
    documentId: resource.nullable(),
    documentTitle: z.string().nullable(),
    quote: z.string().nullable(),
    headRevision: revision.nullable(),
    answer: record.nullable(),
    unorderedAnswers: z.boolean(),
    decision: record.nullable(),
    review: z
        .strictObject({
            action: z.enum(["conflict", "reopen", "maintain", "resolved"]),
            reason: z.string(),
            authorId: resource,
            createdAt: z.string(),
        })
        .nullable(),
    implementation: z
        .strictObject({
            version: revision,
            decisionId: resource,
            change: z.string(),
            evidence: z.string(),
        })
        .nullable(),
    staleSource: z.boolean(),
    staleDecision: z.boolean(),
    needsAnswer: z.boolean(),
    newAnswer: z.boolean(),
    disputed: z.boolean(),
    staleImplementation: z.boolean(),
});
export const reviewPage = z.strictObject({
    rows: z.array(reviewRow),
    total: z.int().nonnegative(),
});
export const reviewContext = z.strictObject({
    blocks: z.array(
        z.strictObject({
            ordinal: z.int(),
            body: z.string(),
            selected: z.boolean(),
        }),
    ),
    replies: z.array(record.extend({ itemRevision: revision.nullable() })),
    decisions: z.array(record),
    reviews: z.array(reviewRow.shape.review.unwrap()),
});
export type ReviewRow = z.infer<typeof reviewRow>;
export type ReviewAction = z.infer<typeof reviewAction>;
export type ReviewEntry = z.infer<typeof reviewEntry>;
export type ReviewResult = z.infer<typeof reviewResults>["results"][number];
export type ReviewFilter = z.infer<typeof reviewFilter>;
export type ReviewPage = z.infer<typeof reviewPage>;
export type ReviewContext = z.infer<typeof reviewContext>;

export function reviewReasons(row: ReviewRow) {
    const reasons: string[] = [];
    if (row.staleSource) reasons.push("来源已更新");
    if (row.disputed)
        reasons.push(
            row.review?.action === "conflict" ? "答复冲突" : "已重新打开",
        );
    if (row.staleDecision) reasons.push("决定基于旧原文");
    if (row.unorderedAnswers) reasons.push("升级前答复先后不明");
    if (row.needsAnswer)
        reasons.push(
            row.answer || row.unorderedAnswers ? "待重新答复" : "未答复",
        );
    else if (row.newAnswer) reasons.push("有新答复");
    else if (!row.decision) reasons.push("待决定");
    if (row.staleImplementation) reasons.push("落地回执仅适用旧版");
    else if (row.decision && !row.implementation) reasons.push("缺落地回执");
    if (row.importedState === "applied" || row.importedState === "unverified")
        reasons.push("导入记录未核验");
    return reasons.length ? reasons : ["已决定"];
}

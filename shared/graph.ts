import { z } from "zod";
import { operation, revision, source } from "./documents.ts";
import { itemStatus, text, title } from "./items.ts";
import { dependency } from "./team.ts";

const key = z.uuidv7().refine((value) => value === value.toLowerCase());
const command = operation.extend({ revision });
export const edge = dependency.extend({ targetId: key });
export const unlink = command.extend({ targetId: key });
export const decompose = command.extend({
    title,
    description: z.string().trim().max(100000),
    assigneeId: key,
    required: z.boolean(),
});
export const alternative = command.extend({ title, body: text });
export const choice = command.extend({ alternativeId: key, reason: text });
const selection = z.strictObject({
    start: z.int32().nonnegative(),
    end: z.int32().positive(),
    quote: z.string().min(1).max(4096),
});
const annotation = z
    .discriminatedUnion("kind", [
        selection.extend({ kind: z.literal("source"), revision }),
        selection.extend({ kind: z.literal("candidate"), candidateId: key }),
    ])
    .refine((s) => s.end - s.start === s.quote.length && !!s.quote.trim());
export const comment = command.extend({
    body: text,
    parentId: key.optional(),
    annotation: annotation.optional(),
    mentions: z
        .array(key)
        .max(50)
        .refine((ids) => new Set(ids).size === ids.length)
        .default([]),
});
export const comments = z.array(
    z.strictObject({
        id: key,
        authorId: key,
        body: text,
        createdAt: z.string(),
        parentId: key.nullable(),
        questionId: key.nullable(),
        mentions: z.array(key),
        annotation: z
            .discriminatedUnion("kind", [
                z.strictObject({ kind: z.literal("source"), source }),
                selection.extend({
                    kind: z.literal("candidate"),
                    candidateId: key,
                    version: revision,
                }),
                z.strictObject({ kind: z.literal("hidden") }),
            ])
            .nullable(),
    }),
);
const target = z.strictObject({
    id: key,
    title,
    status: itemStatus,
    assigneeId: key.nullable(),
    ownerId: key,
});
export const targets = z.array(target);
export const graph = z.strictObject({
    edges: z.array(
        target.extend({
            incoming: z.boolean(),
            relation: dependency.shape.relation,
            required: z.boolean(),
            ready: z.boolean(),
        }),
    ),
    alternatives: z.array(
        z.strictObject({
            id: key,
            title,
            body: text,
            authorId: key,
            createdAt: z.string(),
        }),
    ),
    choices: z.array(
        z.strictObject({
            alternativeId: key,
            reason: text,
            deciderId: key,
            revision,
            createdAt: z.string(),
        }),
    ),
});
export type Graph = z.infer<typeof graph>;
export type Comment = z.infer<typeof comments>[number];
export type Annotation = z.infer<typeof annotation>;
export type GraphWrite = {
    edge: z.infer<typeof edge>;
    unlink: z.infer<typeof unlink>;
    decompose: z.infer<typeof decompose>;
    alternative: z.infer<typeof alternative>;
    choose: z.infer<typeof choice>;
    comment: z.infer<typeof comment>;
};

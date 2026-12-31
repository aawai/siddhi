import { z } from "zod";
import { id, name } from "./identity.ts";
export const revision = z.int32().positive();
export const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const scope = z.strictObject({
    workspaceId: id,
    projectId: id.nullable(),
    private: z.boolean().default(false),
});
export const operation = z.strictObject({ operationId: id });
const attribute = z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(z.number()),
]);
const attrs = z.record(z.string(), attribute);
export type ProseNode = {
    type: string;
    attrs?: z.infer<typeof attrs>;
    text?: string;
    marks?: { type: string; attrs?: z.infer<typeof attrs> }[];
    content?: ProseNode[];
};
const node: z.ZodType<ProseNode> = z.lazy(() =>
    z.strictObject({
        type: z.string().min(1).max(60),
        attrs: attrs.optional(),
        text: z.string().optional(),
        marks: z
            .array(
                z.strictObject({
                    type: z.string().min(1).max(60),
                    attrs: attrs.optional(),
                }),
            )
            .max(16)
            .optional(),
        content: z.array(node).optional(),
    }),
);
export const block = z.strictObject({
    type: z.string().min(1).max(60),
    attrs: z.object({ blockId: id }).catchall(attribute),
    content: z.array(node).optional(),
});
export const body = z
    .strictObject({
        type: z.literal("doc"),
        content: z.array(block).min(1).max(10000),
    })
    .refine(
        (doc) =>
            new Set(doc.content.map((b) => b.attrs.blockId)).size ===
            doc.content.length,
        "块标识不能重复",
    );
export const baseDocument = z.strictObject({ revision, digest });
export const createDocument = operation.extend({
    ...scope.shape,
    title: name,
    body,
});
export const saveDocument = operation.extend({
    base: baseDocument,
    title: name,
    body,
});
export const source = z
    .strictObject({
        documentId: id,
        revision,
        blockId: id,
        start: z.int().nonnegative(),
        end: z.int().positive(),
        quote: z.string().min(1).max(4096),
    })
    .refine(
        (s) => s.end - s.start === s.quote.length && s.quote.trim().length > 0,
        "选区与原文长度不符",
    );
export const documentSummary = scope.extend({
    id,
    title: name,
    revision,
    authorId: id,
    updatedAt: z.string(),
});
export const documentVersion = baseDocument.extend({
    title: name,
    authorId: id,
    createdAt: z.string(),
});
export const documentDetail = documentSummary.extend({
    body,
    digest,
    versions: z.array(documentVersion),
});
export type Source = z.infer<typeof source>;
export type Body = z.infer<typeof body>;
export type Block = z.infer<typeof block>;
export type DocumentDetail = z.infer<typeof documentDetail>;
export type DocumentSummary = z.infer<typeof documentSummary>;
export type CreateDocument = z.infer<typeof createDocument>;
export type SaveDocument = z.infer<typeof saveDocument>;

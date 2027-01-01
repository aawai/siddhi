import { z } from "zod";
import { id } from "./identity.ts";
import { digest, operation } from "./documents.ts";
import { maxRequestBytes } from "./http.ts";

export const chunkBytes = maxRequestBytes;
export const maxFileBytes = 16 * 1024 ** 3;
const bytes = z.int().min(0).max(maxFileBytes);
const fileName = z
    .string()
    .trim()
    .min(1)
    .max(220)
    .refine(
        (s) =>
            ![".", ".."].includes(s) && !/[\\/]/.test(s) && !/\p{Cc}/u.test(s),
    );
const mediaType = z
    .string()
    .max(128)
    .regex(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/);
export const attachmentStart = operation
    .extend({
        documentId: id.optional(),
        itemId: id.optional(),
        name: fileName,
        mime: mediaType,
        bytes: bytes.positive(),
        expectedDigest: digest.optional(),
    })
    .refine(
        (v) => Boolean(v.itemId) !== Boolean(v.documentId),
        "需指定一份文档或一个事项",
    );
export const chunkOffset = z
    .string()
    .regex(/^(?:0|[1-9]\d{0,10})$/)
    .transform(Number)
    .pipe(bytes);
export const attachmentInfo = z.strictObject({
    id,
    documentId: id.nullable(),
    itemId: id.nullable(),
    ownerId: id,
    name: fileName,
    mime: mediaType,
    bytes,
    received: bytes,
    digest: digest.nullable(),
    createdAt: z.string(),
});
export const storageUsage = z.strictObject({
    quota: z.int().nonnegative(),
    used: z.int().nonnegative(),
    reserved: z.int().nonnegative(),
});
export const attachmentList = z.strictObject({
    files: z.array(attachmentInfo),
    usage: storageUsage.optional(),
});
export const attachmentPath = (fileId: string) =>
    "/api/v1/attachments/" + id.parse(fileId) + "/content";
export const imagePath =
    /^\/api\/v1\/attachments\/([\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12})\/content$/;
export type AttachmentStart = z.infer<typeof attachmentStart>;
export type AttachmentInfo = z.infer<typeof attachmentInfo>;

import { z } from "zod";
import { id } from "./identity.ts";
import { digest, operation, revision, scope } from "./documents.ts";
import { attachmentStart } from "./attachments.ts";
import { legacyEntry, legacySource } from "./team.ts";

// Narrow projections of spec-clarify export --format json (schemaVersion 1).
// Drop all identity fields, including assignments and the old user's role.
const externalId = z
    .string()
    .min(1)
    .max(300)
    .refine((s) => s.trim() === s);
const timestamp = z.iso.datetime({ offset: true });
const event = z.object({ id: z.int().positive(), createdAt: timestamp });
const timeline = z
    .array(
        z.discriminatedUnion("type", [
            event.extend({
                type: z.enum(["clarification", "comment"]),
                body: z.string().nullable(),
                itemDigest: z.string(),
                replyToId: z.int().nullable(),
                needsReply: z.boolean(),
                retracted: z.object({ at: timestamp }).nullable(),
            }),
            event.extend({
                type: z.literal("resolution"),
                action: z.enum(["applied", "reopened"]),
                clarificationId: z.int().positive(),
                note: z.string().nullable(),
            }),
            event.extend({
                type: z.literal("discussion_ack"),
                afterEntryId: z.int().positive(),
                note: z.string().nullable(),
            }),
            event.extend({ type: z.literal("assignment") }),
        ]),
    )
    .max(98);
export const reviewExport = z
    .object({
        schemaVersion: z.literal(1),
        generatedAt: timestamp,
        title: z.string().min(1),
        sources: z.array(externalId).min(1),
        items: z.array(
            z.object({
                id: externalId,
                title: z.string().min(1),
                group: z.object({ title: z.string(), source: externalId }),
                line: z.int().positive(),
                severity: z.string().nullable(),
                status: z.enum(["open", "clarified", "stale"]),
                applied: z.boolean(),
                digest: z.string().regex(/^[0-9a-f]{16}$/),
                fields: z.array(
                    z.object({ label: z.string(), value: z.string() }),
                ),
                body: z.string().nullable(),
                timeline,
            }),
        ),
        removedItems: z.array(z.object({ id: externalId, timeline })),
    })
    .refine(
        (r) =>
            r.items.length + r.removedItems.length > 0 &&
            r.items.length + r.removedItems.length <= 500,
    );
export type ReviewExport = z.infer<typeof reviewExport>;

const path = z
    .string()
    .max(2048)
    .refine(
        (value) =>
            value.startsWith("notes/") &&
            value
                .split("/")
                .every(
                    (part) =>
                        part.length > 0 &&
                        part !== "." &&
                        part !== ".." &&
                        !/[\\:\p{Cc}]/u.test(part),
                ),
    );
const asset = z.object({
    path,
    name: attachmentStart.shape.name,
    mimeType: attachmentStart.shape.mime,
    size: attachmentStart.shape.bytes,
    kind: z.enum(["image", "file"]),
    sha256: digest,
    listed: z.boolean(),
    mounted: z.boolean(),
    problem: z.enum(["missing", "checksum"]).optional(),
});
const note = z.object({
    id: externalId,
    path: path.refine((s) => s.endsWith(".md")),
    directoryId: externalId.nullable(),
    title: z.string().nullable(),
    sha256: digest,
    prefix: z.string(),
    suffix: z.string(),
    missing: z.boolean(),
    unresolved: z.int().nonnegative().optional(),
    links: z.array(
        z
            .union([
                z.strictObject({ documentId: externalId }),
                z.strictObject({ assetPath: path }),
            ])
            .nullable(),
    ),
    linksSha256: digest,
    assets: z.array(asset).max(98),
});
export const searcherManifest = z.object({
    version: z.literal(2),
    directories: z.array(
        z.object({
            id: externalId,
            path,
            parentId: externalId.nullable(),
            name: z.string(),
        }),
    ),
    documents: z.array(note).min(1).max(2000),
});
export type SearcherNote = z.infer<typeof note>;
export const importMaterial = z.discriminatedUnion("source", [
    z.strictObject({ source: z.literal("spec-clarify"), review: reviewExport }),
    z.strictObject({
        source: z.literal("searcher"),
        version: z.literal(2),
        document: note,
        markdown: z
            .string()
            .max(100000)
            .refine((s) => s.trim().length > 0),
    }),
]);
export const importRequest = operation.extend({
    ...scope.shape,
    respondentId: id,
    material: importMaterial,
});
export type ImportMaterial = z.infer<typeof importMaterial>;

export const provenance = legacySource
    .extend({
        documentId: id,
        revision,
        entries: z.array(legacyEntry.extend({ itemId: id.nullable() })),
    })
    .nullable();
export type ProvenanceRecord = NonNullable<z.infer<typeof provenance>>;

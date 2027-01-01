import { z } from "zod";
import { id, name } from "./identity.ts";
import { operation, revision } from "./documents.ts";

export const linkKnowledge = operation.extend({
    documentId: id,
    revision,
    itemRevision: revision,
});
export const itemLinks = z.array(
    z.strictObject({
        documentId: id,
        title: name,
        revision,
        itemRevision: revision,
    }),
);
export const documentLinks = z.array(
    z.strictObject({
        itemId: id,
        title: z.string(),
        revision,
        itemRevision: revision,
    }),
);
export const templateRef = z.strictObject({
    templateId: id,
    version: revision,
});
const ruleText = z.string().trim().max(2000);
export const templateRules = z.strictObject({
    kind: z.enum(["team", "software", "comic", "novel"]),
    name,
    scope: ruleText.min(1),
    exclusions: ruleText,
    preserve: ruleText,
    checks: z
        .array(ruleText.min(1).regex(/^[^\r\n]+$/))
        .min(1)
        .max(30)
        .refine(
            (checks) => new Set(checks).size === checks.length,
            "检查项不能重复",
        ),
});
export const publishTemplate = operation.extend({
    revision,
    previous: templateRef.nullable(),
    rules: templateRules,
    independentRules: z.literal(true),
});
export const publicationStopped = z.strictObject({
    state: z.literal("stopped"),
});
export const templateVersion = templateRef.extend({
    projectId: id.nullable(),
    documentId: id,
    revision,
    title: name,
    maintainerId: id,
    maintainer: z.string(),
    rules: templateRules,
});
export type TemplateVersion = z.infer<typeof templateVersion>;
export type TemplateRules = z.infer<typeof templateRules>;

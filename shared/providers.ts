import { z } from "zod";
import { id } from "./identity.ts";
import { operation, revision } from "./documents.ts";
import { micros } from "./execution.ts";

export const protocol = z.enum(["openai", "anthropic"]);
export const modelPurpose = z.enum(["catalog", "probe", "generation"]);
export const sourceKind = z.enum(["public", "private", "loopback"]);
export const settingOrigin = z.enum(["provider", "manual", "unknown"]);
export const modelKey = z
    .string()
    .trim()
    .min(1)
    .max(256)
    .regex(/^[^\p{Cc}]+$/u);
export const endpoint = z
    .url({ protocol: /^https?$/ })
    .max(2048)
    .refine((v) => {
        const url = URL.parse(v);
        if (!url || url.hostname.includes("*")) return false;
        return (
            /^https?:\/\//.test(v) &&
            !url.username &&
            !url.password &&
            !/[?#\\\s]/.test(v) &&
            !v.split("/")[2].includes("@")
        );
    }, "基础地址不允许包含凭据、空白、查询或片段");
export const originGrant = operation.extend({
    origin: endpoint.refine((value) => URL.parse(value)?.origin === value),
    kind: sourceKind,
    purpose: modelPurpose,
    allow: z.boolean(),
    plaintext: z.boolean(),
});
export const providerChange = operation.extend({
    providerId: id.nullable(),
    revision: z.int32().nonnegative(),
    name: z.string().trim().min(1).max(100),
    protocol,
    baseUrl: endpoint,
    enabled: z.boolean(),
    key: z
        .string()
        .regex(/^[\x21-\x7e]{1,8192}$/)
        .nullable()
        .optional(),
});
export const ability = z.strictObject({
    supported: z.boolean().nullable(),
    source: settingOrigin,
});
export const modelInfo = z.strictObject({
    text: ability,
    tools: ability,
    vision: ability,
    image: ability,
    contextTokens: z.int().positive().nullable(),
    contextSource: settingOrigin,
});
export const modelChange = operation.extend({
    providerId: id,
    providerRevision: revision,
    modelId: id.nullable(),
    revision: z.int32().nonnegative(),
    name: modelKey,
    displayName: modelKey,
    enabled: z.boolean(),
    isDefault: z.boolean(),
    info: modelInfo,
    inputMicrosPerMillion: micros.nullable(),
    outputMicrosPerMillion: micros.nullable(),
});
export const providerView = z.strictObject({
    id,
    revision,
    name: z.string(),
    protocol,
    baseUrl: endpoint,
    enabled: z.boolean(),
    credential: z.enum(["configured", "missing", "reauthorize"]),
    lastRefresh: z.string().nullable(),
    lastError: z.string().nullable(),
});
export const modelView = modelChange
    .omit({ operationId: true, modelId: true, providerRevision: true })
    .extend({ id, revision });
export const modelDirectory = z.strictObject({
    providers: z.array(providerView),
    models: z.array(modelView),
    enabled: z.boolean(),
    generation: revision,
});
export type ModelView = z.infer<typeof modelView>;
export type ProviderView = z.infer<typeof providerView>;
export type ModelInfo = z.infer<typeof modelInfo>;
export type ModelDirectory = z.infer<typeof modelDirectory>;
export type ModelPurpose = z.infer<typeof modelPurpose>;
export type SourceKind = z.infer<typeof sourceKind>;

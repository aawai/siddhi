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
// The editor, API, and pinned transport must agree on the original spelling.
// Reject aliases before the URL parser can normalize them into a new grant.
export function endpointUrl(value: string): URL | null {
    if (value.length > 2048) return null;
    const parts =
        /^https?:\/\/(\[[\da-fA-F:.]+\]|[A-Za-z0-9.-]+)(?::[1-9]\d{0,4})?((?:\/[A-Za-z0-9._~-]+)*\/?)$/.exec(
            value,
        );
    const url = URL.parse(value);
    if (!parts || !url || url.pathname !== (parts[2] || "/")) return null;
    const name = url.hostname;
    if (!name.startsWith("[")) {
        if (
            parts[1].toLowerCase() !== name ||
            name.length > 253 ||
            name
                .split(".")
                .some(
                    (label) =>
                        !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
                )
        )
            return null;
        if (/^(?:metadata|instance-data)(?:\.|$)/.test(name)) return null;
    }
    return url;
}
export const endpoint = z
    .string()
    .max(2048)
    .refine(
        (value) => endpointUrl(value) !== null,
        "请填写明确的 HTTP(S) 基础地址，不使用凭据、简写 IP、异常路径、查询或片段",
    );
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
    anonymous: z.boolean().optional(),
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
    credential: z.enum(["configured", "missing", "reauthorize", "anonymous"]),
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

export const controlChange = operation.extend({
    generation: revision,
    enabled: z.boolean(),
});
export const catalogRequest = operation.extend({
    providerId: id,
    providerRevision: revision,
    generation: revision,
    purpose: z.enum(["catalog", "probe"]),
});
export const allowedOrigin = originGrant.omit({ operationId: true });
export const originDirectory = z.array(allowedOrigin);
export const exitView = z.strictObject({
    purpose: modelPurpose.nullable(),
    operationId: id,
    generation: revision,
    at: z.string(),
    providerId: id.nullable(),
    event: z.enum([
        "enabled",
        "disabled",
        "permitted",
        "dispatched",
        "cancelled",
        "refused",
    ]),
    code: z.string().nullable(),
});
export const exitHistory = z.strictObject({
    recent: exitView.array(),
    lastExit: exitView.nullable(),
    lastClosure: exitView.nullable(),
});
export type ExitView = z.infer<typeof exitView>;
export type OriginPermission = z.infer<typeof allowedOrigin>;
export type ProviderChange = z.infer<typeof providerChange>;
export type ModelChange = z.infer<typeof modelChange>;
export type CatalogRequest = z.infer<typeof catalogRequest>;
export type ControlChange = z.infer<typeof controlChange>;
export type OriginGrant = z.infer<typeof originGrant>;
export type CatalogEntry = { name: string; info: ModelInfo };

import { isDeepStrictEqual } from "node:util";
import {
    modelKey,
    type CatalogEntry,
    type ModelInfo,
} from "../../shared/providers.ts";
import { invalid, Rejection } from "../write.ts";

const abilities = ["text", "tools", "vision", "image"] as const;
// Searcher cd5f95e, src/shared/ai/model-capabilities.ts: positive integer
// capacity aliases only. No name-based presets or inference.
const capacities = [
    "contextWindow",
    "context_length",
    "maxInputTokens",
    "contextLength",
    "context_window",
    "max_context_tokens",
];

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function context(row: Record<string, unknown>) {
    for (const source of [row, row.metadata]) {
        if (!record(source)) continue;
        for (const field of capacities) {
            const value = source[field];
            if (
                typeof value === "number" &&
                Number.isSafeInteger(value) &&
                value > 0
            )
                return value;
        }
    }
    return null;
}

export function emptyInfo(): ModelInfo {
    return {
        text: { supported: null, source: "unknown" },
        tools: { supported: null, source: "unknown" },
        vision: { supported: null, source: "unknown" },
        image: { supported: null, source: "unknown" },
        contextTokens: null,
        contextSource: "unknown",
    };
}

export function parseCatalog(body: unknown): CatalogEntry[] {
    const error = new Rejection(
        422,
        "CATALOG_INVALID",
        "服务商返回的模型清单无效",
    );
    if (!record(body) || !Array.isArray(body.data) || body.data.length > 4096)
        throw error;
    const entries = new Map<string, CatalogEntry>();
    for (const row of body.data) {
        if (!record(row)) throw error;
        const id = modelKey.safeParse(row.id);
        if (!id.success || id.data !== row.id || /\p{Cs}/u.test(id.data))
            throw error;
        const info = emptyInfo();
        info.contextTokens = context(row);
        if (info.contextTokens !== null) info.contextSource = "provider";
        for (const key of abilities) {
            const flag = record(row.capabilities)
                ? row.capabilities[key]
                : undefined;
            const supported = record(flag)
                ? flag.supported
                : (flag ?? row[`supports_${key}`]);
            if (typeof supported === "boolean")
                info[key] = { supported, source: "provider" };
        }
        const previous = entries.get(id.data);
        if (previous && !isDeepStrictEqual(previous.info, info)) throw error;
        entries.set(id.data, { name: id.data, info });
    }
    return [...entries.values()];
}

export function validateEdit(next: ModelInfo, old?: ModelInfo) {
    function verify(
        source: ModelInfo["contextSource"],
        value: number | boolean | null,
        prior: ModelInfo["contextSource"] | undefined,
        previous: number | boolean | null | undefined,
    ) {
        if (
            (source === "unknown") !== (value === null) ||
            (source === "provider" && (prior !== source || value !== previous))
        )
            invalid("服务商声明已变化或不存在，请核对后手动填写");
    }
    for (const key of abilities)
        verify(
            next[key].source,
            next[key].supported,
            old?.[key].source,
            old?.[key].supported,
        );
    verify(
        next.contextSource,
        next.contextTokens,
        old?.contextSource,
        old?.contextTokens,
    );
}

export function mergeInfo(discovered: ModelInfo, saved: ModelInfo) {
    const info = { ...discovered };
    for (const key of abilities)
        if (saved[key].source === "manual") info[key] = saved[key];
    if (saved.contextSource === "manual") {
        info.contextTokens = saved.contextTokens;
        info.contextSource = "manual";
    }
    return info;
}

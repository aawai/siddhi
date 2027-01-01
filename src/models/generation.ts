import { z } from "zod";
import type { ModelView } from "../../shared/providers.ts";
import { Rejection } from "../write.ts";

function denied(): never {
    throw new Rejection(
        422,
        "GENERATION_RESTRICTED",
        "模型、能力、价格或生成参数不符合授权范围",
    );
}

const string = z.string();
const optional = string.optional();
const flag = z.boolean().optional();
const limit = z.int().positive().optional();
const toolName = string.regex(/^[a-zA-Z0-9_.-]{1,128}$/);
const callId = string.min(1).max(512);
const object = z.strictObject;
const record = z.record(string, z.unknown());
const text = object({ type: z.literal("text"), text: string });
const content = z.union([string, text.array().min(1)]);
const definition = {
    name: toolName,
    description: optional,
    strict: flag,
    parameters: record.optional(),
};
const custom = {
    name: toolName,
    description: optional,
    format: z
        .union([
            object({ type: z.literal("text") }),
            object({
                type: z.literal("grammar"),
                syntax: z.enum(["lark", "regex"]),
                definition: string,
            }),
        ])
        .optional(),
};
const common = {
    model: string,
    stream: flag,
    temperature: z.number().min(0).max(2).optional(),
    top_p: z.number().min(0).max(1).optional(),
};
const effort = z
    .enum(["none", "minimal", "low", "medium", "high", "xhigh"])
    .optional();
const choices = z.enum(["none", "auto", "required"]);
const role = z.enum(["user", "assistant", "developer", "system"]);
const chatCalls = z.discriminatedUnion("type", [
    object({
        id: callId,
        type: z.literal("function"),
        function: object({ name: toolName, arguments: string }),
    }),
    object({
        id: callId,
        type: z.literal("custom"),
        custom: object({ name: toolName, input: string }),
    }),
]);
const chat = object({
    ...common,
    store: flag,
    parallel_tool_calls: flag,
    n: z.literal(1).optional(),
    messages: z
        .union([
            object({ role, content, name: optional }),
            object({
                role: z.literal("assistant"),
                content: content.nullish(),
                name: optional,
                tool_calls: chatCalls.array().min(1),
                reasoning_content: optional,
            }),
            object({
                role: z.literal("tool"),
                content,
                tool_call_id: callId,
                name: optional,
            }),
        ])
        .array()
        .min(1),
    tools: z
        .discriminatedUnion("type", [
            object({
                type: z.literal("function"),
                function: object(definition),
            }),
            object({ type: z.literal("custom"), custom: object(custom) }),
        ])
        .array()
        .optional(),
    tool_choice: z
        .union([
            choices,
            object({
                type: z.literal("function"),
                function: object({ name: toolName }),
            }),
            object({
                type: z.literal("custom"),
                custom: object({ name: toolName }),
            }),
        ])
        .optional(),
    reasoning_effort: effort,
    max_tokens: limit,
    max_completion_tokens: limit,
    stream_options: object({
        include_usage: flag,
        include_obfuscation: flag,
    }).optional(),
    stop: z.union([string, string.array().max(4)]).optional(),
    response_format: object({
        type: z.enum(["text", "json_object"]),
    }).optional(),
});
const status = z.enum(["completed", "in_progress", "incomplete"]).optional();
const inputText = object({ type: z.literal("input_text"), text: string });
const outputText = object({
    type: z.literal("output_text"),
    text: string,
    annotations: z.array(z.never()).optional(),
    logprobs: z.array(z.never()).optional(),
});
const result = z.union([string, inputText.array()]);
const history = z.union([
    object({
        type: z.literal("message").optional(),
        role,
        content: z.union([
            string,
            z.union([inputText, outputText]).array().min(1),
        ]),
        status,
        id: optional,
        phase: z.enum(["commentary", "final_answer"]).optional(),
    }),
    object({
        type: z.literal("function_call"),
        id: optional,
        status,
        call_id: callId,
        name: toolName,
        arguments: string,
    }),
    object({
        type: z.literal("custom_tool_call"),
        id: optional,
        status,
        call_id: callId,
        name: toolName,
        input: string,
    }),
    object({
        type: z.enum(["function_call_output", "custom_tool_call_output"]),
        id: optional,
        status,
        call_id: callId,
        output: result,
    }),
    object({
        type: z.literal("reasoning"),
        id: optional,
        status,
        encrypted_content: string.min(1).optional(),
        summary: object({
            type: z.literal("summary_text"),
            text: string,
        }).array(),
        content: object({ type: z.literal("reasoning_text"), text: string })
            .array()
            .nullish(),
    }).refine(
        (item) =>
            item.encrypted_content ||
            item.summary.length ||
            item.content?.length,
    ),
]);
const responses = object({
    ...common,
    store: flag,
    parallel_tool_calls: flag,
    instructions: optional,
    input: z.union([string.min(1), history.array().min(1)]),
    max_output_tokens: limit,
    tools: z
        .discriminatedUnion("type", [
            object({ type: z.literal("function"), ...definition }),
            object({ type: z.literal("custom"), ...custom }),
        ])
        .array()
        .optional(),
    tool_choice: z
        .union([
            choices,
            object({ type: z.enum(["function", "custom"]), name: toolName }),
        ])
        .optional(),
    reasoning: object({
        effort,
        summary: z.enum(["auto", "concise", "detailed"]).optional(),
    }).optional(),
    text: object({
        verbosity: z.enum(["low", "medium", "high"]).optional(),
        format: z
            .union([
                object({ type: z.enum(["text", "json_object"]) }),
                object({
                    type: z.literal("json_schema"),
                    name: toolName,
                    description: optional,
                    schema: record,
                    strict: flag,
                }),
            ])
            .optional(),
    }).optional(),
    include: z.literal("reasoning.encrypted_content").array().optional(),
    prompt_cache_key: optional,
    truncation: z.enum(["auto", "disabled"]).optional(),
    client_metadata: z
        .record(
            string,
            string.refine((v) => !v.includes("://")),
        )
        .optional(),
});
const blocks = z.discriminatedUnion("type", [
    text,
    object({
        type: z.literal("tool_use"),
        id: callId,
        name: toolName,
        input: record,
    }),
    object({
        type: z.literal("tool_result"),
        tool_use_id: callId,
        content: content.optional(),
        is_error: flag,
    }),
    object({
        type: z.literal("thinking"),
        thinking: string,
        signature: string,
    }),
    object({ type: z.literal("redacted_thinking"), data: string }),
]);
const messages = object({
    ...common,
    system: content.optional(),
    max_tokens: limit,
    stop_sequences: string.array().optional(),
    top_k: limit,
    messages: object({
        role: z.enum(["assistant", "user"]),
        content: z.union([string, blocks.array().min(1)]),
    })
        .array()
        .min(1),
    tools: object({
        name: toolName,
        description: optional,
        input_schema: record,
        strict: flag,
    })
        .array()
        .optional(),
    tool_choice: z
        .union([
            object({
                type: z.enum(["auto", "any", "none"]),
                disable_parallel_tool_use: flag,
            }),
            object({
                type: z.literal("tool"),
                name: toolName,
                disable_parallel_tool_use: flag,
            }),
        ])
        .optional(),
    thinking: z
        .union([
            object({ type: z.enum(["disabled", "adaptive"]) }),
            object({
                type: z.literal("enabled"),
                budget_tokens: z.int().positive(),
            }),
        ])
        .optional(),
});

// Bound validation before expanding unions. Tool schemas and arguments are data,
// never a second route for remote references or provider extension parameters.
function checkTree(body: unknown) {
    let remaining = 50000;
    function walk(value: unknown, depth: number) {
        if (--remaining < 0 || depth > 48) denied();
        if (
            value === null ||
            typeof value === "boolean" ||
            typeof value === "string" ||
            (typeof value === "number" && Number.isFinite(value))
        )
            return;
        if (typeof value !== "object") denied();
        if (Array.isArray(value)) {
            for (const item of value) walk(item, depth + 1);
            return;
        }
        if (
            Object.getPrototypeOf(value) !== Object.prototype &&
            Object.getPrototypeOf(value) !== null
        )
            denied();
        for (const [key, item] of Object.entries(value)) {
            if (
                [
                    "__proto__",
                    "constructor",
                    "prototype",
                    "$id",
                    "$dynamicRef",
                    "$recursiveRef",
                ].includes(key)
            )
                denied();
            if (
                key === "$ref" &&
                (typeof item !== "string" || !item.startsWith("#/"))
            )
                denied();
            if (
                key === "$schema" &&
                (typeof item !== "string" ||
                    !/^https?:\/\/json-schema\.org\/draft[-/][\d-]+\/schema#?$/.test(
                        item,
                    ))
            )
                denied();
            walk(item, depth + 1);
        }
    }
    walk(body, 0);
}

export function charge(model: ModelView, input: number, output: number) {
    function cost(tokens: number, rate: number | null) {
        if (rate === null || !Number.isSafeInteger(rate) || rate < 0) denied();
        return (BigInt(tokens) * BigInt(rate) + 999999n) / 1000000n;
    }
    const total =
        cost(input, model.inputMicrosPerMillion) +
        cost(output, model.outputMicrosPerMillion);
    if (total > 1000000000000n) denied();
    return Number(total);
}

type Path = "chat/completions" | "responses" | "messages";
export type Prepared = {
    path: Path;
    body: string;
    estimateMicros: number;
    stream: boolean;
};
export function prepareGeneration(
    protocol: "openai" | "anthropic",
    path: string,
    body: unknown,
    model: ModelView,
    maxOutputTokens: number,
): Prepared {
    const { text, tools, contextTokens, contextSource } = model.info;
    if (
        !model.enabled ||
        !text.supported ||
        text.source === "unknown" ||
        contextSource === "unknown" ||
        !contextTokens ||
        !Number.isSafeInteger(contextTokens) ||
        !Number.isSafeInteger(maxOutputTokens) ||
        maxOutputTokens < 1
    )
        denied();
    const context = contextTokens;
    checkTree(body);
    function prepare(
        route: Path,
        data: {
            model: string;
            stream?: boolean;
            tools?: unknown[];
            tool_choice?: unknown;
        },
        output: number,
        historyTools: boolean,
    ) {
        if (
            data.model !== model.name ||
            output > maxOutputTokens ||
            output > context
        )
            denied();
        if (
            (historyTools ||
                data.tools?.length ||
                (data.tool_choice &&
                    data.tool_choice !== "none" &&
                    data.tool_choice !== "auto")) &&
            (!tools.supported || tools.source === "unknown")
        )
            denied();
        return {
            path: route,
            body: JSON.stringify(data),
            estimateMicros: charge(model, context, output),
            stream: data.stream === true,
        };
    }
    if (protocol === "openai" && path === "chat/completions") {
        const { data } = chat.safeParse(body);
        if (
            !data ||
            (data.max_tokens && data.max_completion_tokens) ||
            (data.stream_options && !data.stream)
        )
            denied();
        if (data.store) data.store = false;
        if (data.stream)
            data.stream_options = {
                ...data.stream_options,
                include_usage: true,
            };
        if (!data.max_tokens && !data.max_completion_tokens) {
            if (data.reasoning_effort !== undefined)
                data.max_completion_tokens = maxOutputTokens;
            else data.max_tokens = maxOutputTokens;
        }
        return prepare(
            path,
            data,
            data.max_completion_tokens ?? data.max_tokens!,
            data.messages.some((m) => m.role === "tool" || "tool_calls" in m),
        );
    }
    if (protocol === "openai" && path === "responses") {
        const { data } = responses.safeParse(body);
        if (!data) denied();
        data.store = false;
        data.max_output_tokens ??= maxOutputTokens;
        return prepare(
            path,
            data,
            data.max_output_tokens,
            typeof data.input !== "string" &&
                data.input.some(
                    (item) =>
                        item.type !== undefined &&
                        item.type !== "message" &&
                        item.type !== "reasoning",
                ),
        );
    }
    if (protocol === "anthropic" && path === "messages") {
        const { data } = messages.safeParse(body);
        if (!data) denied();
        data.max_tokens ??= maxOutputTokens;
        if (
            data.thinking?.type === "enabled" &&
            data.thinking.budget_tokens >= data.max_tokens
        )
            denied();
        return prepare(
            path,
            data,
            data.max_tokens,
            data.messages.some(
                (m) =>
                    Array.isArray(m.content) &&
                    m.content.some(
                        (b) =>
                            b.type === "tool_use" || b.type === "tool_result",
                    ),
            ),
        );
    }
    denied();
}

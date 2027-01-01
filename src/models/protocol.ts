import type { ModelView } from "../../shared/providers.ts";
import { Rejection } from "../write.ts";
import { charge, prepareGeneration, type Prepared } from "./generation.ts";

export { prepareGeneration };

type Fields = Record<string, unknown>;
const encoder = new TextEncoder();
const maxBytes = 32 * 1024 * 1024;
const maxFrame = 2 * 1024 * 1024;

function invalid(): never {
    throw new Rejection(
        503,
        "GENERATION_UNVERIFIED",
        "模型响应或用量无法核实，需对账",
    );
}
function fields(value: unknown): Fields {
    if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
    return value as Fields;
}
function count(value: unknown) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
        invalid();
    return value;
}

// Count members before JSON.parse collapses duplicate keys (including escaped
// aliases). Limit nesting before walking any provider-controlled object.
function parse(source: string, key: string | null) {
    let members = 0,
        depth = 0,
        separators = 0;
    for (let i = 0; i < source.length; i++) {
        const c = source[i];
        if (c === '"') {
            while (++i < source.length && source[i] !== '"')
                if (source[i] === "\\") i++;
        } else if (c === ":") members++;
        else if (c === "," && ++separators > 100000) invalid();
        else if (c === "{" || c === "[") {
            if (++depth > 48) invalid();
        } else if (c === "}" || c === "]") depth--;
    }
    const data = fields(JSON.parse(source));
    const text = (data.response as Fields | undefined)?.text ?? data.text;
    const format = (text as Fields | undefined)?.format;
    let remaining = 100000;
    function inspect(value: unknown, business = false) {
        if (--remaining < 0) invalid();
        if (typeof value === "string" && key && value.includes(key)) invalid();
        if (typeof value === "number" && !Number.isFinite(value)) invalid();
        if (Array.isArray(value)) {
            for (const item of value) inspect(item, business);
        } else if (value && typeof value === "object") {
            for (const [name, item] of Object.entries(value)) {
                members--;
                if (key && name.includes(key)) invalid();
                // Tool input and echoed schemas are user-defined data. Still
                // check their size, duplicate fields and credential exposure.
                const payload =
                    business ||
                    (name === "schema" && value === format) ||
                    (name === "input" && fields(value).type === "tool_use") ||
                    (name === "tools" &&
                        (value === data || value === data.response));
                if (
                    !payload &&
                    item != null &&
                    /^(?:errors?|diagnostics?|debug|traceback|stack|exception|warnings?)$/i.test(
                        name,
                    )
                )
                    invalid();
                if (
                    !payload &&
                    name === "usage" &&
                    item != null &&
                    value !== data &&
                    value !== data.message &&
                    value !== data.response
                )
                    invalid();
                inspect(item, payload);
            }
        }
    }
    inspect(data);
    if (members !== 0) invalid();
    return data;
}

// Only protocol payload fields cross the gateway. In particular a Responses
// envelope may echo the entire request (metadata, instructions and tools).
const payloadFields = [
    "id",
    "type",
    "object",
    "model",
    "status",
    "created",
    "created_at",
    "completed_at",
    "incomplete_details",
    "usage",
    "role",
    "content",
    "stop_reason",
    "stop_sequence",
    "choices",
    "output",
    "response",
    "message",
    "index",
    "content_block",
    "delta",
    "item",
    "part",
    "item_id",
    "output_index",
    "content_index",
    "summary_index",
    "sequence_number",
    "text",
    "refusal",
    "arguments",
    "input",
    "name",
    "call_id",
];
function trimEnvelope(data: Fields) {
    if (typeof data.text === "object") delete data.text;
    for (const name of Object.keys(data))
        if (!payloadFields.includes(name)) delete data[name];
}

const responseEvents = [
    "response.created",
    "response.in_progress",
    "response.output_item.added",
    "response.output_item.done",
    "response.content_part.added",
    "response.content_part.done",
    "response.output_text.delta",
    "response.output_text.done",
    "response.function_call_arguments.delta",
    "response.function_call_arguments.done",
    "response.custom_tool_call_input.delta",
    "response.custom_tool_call_input.done",
    "response.reasoning_summary_part.added",
    "response.reasoning_summary_part.done",
    "response.reasoning_summary_text.delta",
    "response.reasoning_summary_text.done",
    "response.reasoning_text.delta",
    "response.reasoning_text.done",
    "response.refusal.delta",
    "response.refusal.done",
    "response.completed",
    "response.incomplete",
];

function meter(prepared: Prepared, model: ModelView, key: string | null) {
    const request = fields(JSON.parse(prepared.body));
    const maximum = count(
        request.max_tokens ??
            request.max_completion_tokens ??
            request.max_output_tokens,
    );
    const { path, stream } = prepared;
    let result:
        | { inputTokens: number; outputTokens: number; actualMicros: number }
        | undefined;
    let ended = false;
    let started = false;
    let input = 0,
        initialOutput = 0;
    let responseId: unknown;
    let cumulative: Fields | undefined;
    let chatFinished = false;
    // Detect credentials split across successive logical deltas, not just TCP reads.
    const suffixes = new Map<string, string>();
    function delta(value: unknown, channel: string) {
        if (!key || typeof value !== "string" || key.length < 2) return;
        const joined = (suffixes.get(channel) ?? "") + value;
        if (joined.includes(key)) invalid();
        suffixes.set(channel, joined.slice(1 - key.length));
        if (suffixes.size > 512) invalid();
    }
    function settle(usage: Fields, inputTokens: number, outputTokens: number) {
        if (
            result ||
            !inputTokens ||
            (outputTokens === 0 &&
                path === "chat/completions" &&
                !chatFinished) ||
            inputTokens > count(model.info.contextTokens) ||
            outputTokens > maximum
        )
            invalid();
        if (
            usage.total_tokens !== undefined &&
            (!Number.isSafeInteger(inputTokens + outputTokens) ||
                count(usage.total_tokens) !== inputTokens + outputTokens)
        )
            invalid();
        const details =
            usage.output_tokens_details ?? usage.completion_tokens_details;
        if (
            details != null &&
            count(fields(details).reasoning_tokens ?? 0) > outputTokens
        )
            invalid();
        const prompt =
            usage.input_tokens_details ?? usage.prompt_tokens_details;
        if (
            prompt != null &&
            count(fields(prompt).cached_tokens ?? 0) > inputTokens
        )
            invalid();
        const actualMicros = charge(model, inputTokens, outputTokens);
        if (actualMicros > prepared.estimateMicros) invalid();
        result = { inputTokens, outputTokens, actualMicros };
    }
    function anthropicInput(usage: Fields) {
        if (
            usage.server_tool_use != null ||
            (usage.service_tier != null && usage.service_tier !== "standard")
        )
            invalid();
        return (
            count(usage.input_tokens) +
            count(usage.cache_read_input_tokens ?? 0) +
            count(usage.cache_creation_input_tokens ?? 0)
        );
    }
    function accept(data: Fields, event: string) {
        if (ended || (result && path !== "messages")) invalid();
        if (
            data.status === "error" ||
            data.status === "failed" ||
            data.status === "cancelled"
        )
            invalid();
        if (
            event &&
            event !== data.type &&
            !(path === "chat/completions" && event === "message")
        )
            invalid();
        if (path === "chat/completions") {
            if (
                data.type !== undefined ||
                data.response != null ||
                data.message != null ||
                !Array.isArray(data.choices) ||
                data.choices.length > 1
            )
                invalid();
            if (data.choices.length) {
                const choice = fields(data.choices[0]);
                if (
                    (choice.index !== undefined && choice.index !== 0) ||
                    choice.finish_reason === "error"
                )
                    invalid();
                if (
                    [
                        "stop",
                        "length",
                        "content_filter",
                        "tool_calls",
                        "function_call",
                    ].includes(String(choice.finish_reason))
                )
                    chatFinished = true;
                if (stream) {
                    const part = fields(choice.delta);
                    delta(part.content, "content");
                    delta(part.reasoning_content, "reasoning");
                    delta(part.refusal, "refusal");
                    if (Array.isArray(part.tool_calls))
                        for (const item of part.tool_calls) {
                            const tool = fields(item);
                            const call = fields(tool.function ?? tool.custom);
                            delta(
                                call.arguments ?? call.input,
                                `tool:${count(tool.index)}`,
                            );
                        }
                }
            }
            if (data.usage != null) {
                const usage = fields(data.usage);
                settle(
                    usage,
                    count(usage.prompt_tokens),
                    count(usage.completion_tokens),
                );
            }
            return;
        }
        if (path === "responses") {
            if (data.message != null || (!stream && data.response != null))
                invalid();
            if (
                stream &&
                (typeof data.type !== "string" ||
                    !responseEvents.includes(data.type) ||
                    data.usage != null)
            )
                invalid();
            if (!stream && data.type != null && data.type !== "response")
                invalid();
            const response = stream
                ? data.response == null
                    ? undefined
                    : fields(data.response)
                : data;
            if (response?.id !== undefined) {
                if (
                    typeof response.id !== "string" ||
                    (responseId !== undefined && response.id !== responseId)
                )
                    invalid();
                responseId = response.id;
            }
            if (
                stream &&
                data.type !== "response.completed" &&
                data.type !== "response.incomplete"
            ) {
                if (
                    response &&
                    data.type !== "response.created" &&
                    data.type !== "response.in_progress"
                )
                    invalid();
                if (
                    response?.usage != null ||
                    (response?.status != null &&
                        response.status !== "in_progress" &&
                        response.status !== "queued")
                )
                    invalid();
                delta(
                    data.delta,
                    `${data.type}:${count(data.output_index ?? 0)}:${count(data.content_index ?? 0)}`,
                );
                return;
            }
            if (!response) invalid();
            const capped = response.status === "incomplete";
            if (stream && (data.type === "response.incomplete") !== capped)
                invalid();
            if (capped) {
                const { reason } = fields(response.incomplete_details);
                if (
                    reason !== "max_output_tokens" &&
                    reason !== "content_filter"
                )
                    invalid();
                response.incomplete_details = { reason };
            } else if (
                (response.status !== undefined &&
                    response.status !== "completed") ||
                response.incomplete_details != null
            )
                invalid();
            const usage = fields(response.usage);
            if (usage.output_tokens === 0 && !stream && !response.status)
                invalid();
            settle(
                usage,
                count(usage.input_tokens),
                count(usage.output_tokens),
            );
            ended = true;
            return;
        }
        if (
            data.response != null ||
            (data.message != null && data.type !== "message_start")
        )
            invalid();
        if (!stream) {
            if (data.type !== undefined && data.type !== "message") invalid();
            const usage = fields(data.usage);
            if (
                usage.output_tokens === 0 &&
                (typeof data.stop_reason !== "string" ||
                    ![
                        "end_turn",
                        "stop_sequence",
                        "max_tokens",
                        "tool_use",
                        "pause_turn",
                        "refusal",
                        "model_context_window_exceeded",
                    ].includes(data.stop_reason))
            )
                invalid();
            settle(usage, anthropicInput(usage), count(usage.output_tokens));
            return;
        }
        if (data.type === "ping" && data.usage == null) return;
        if (data.type === "message_start") {
            if (started || data.usage != null) invalid();
            const usage = fields(fields(data.message).usage);
            input = anthropicInput(usage);
            initialOutput = count(usage.output_tokens ?? 0);
            if (
                !input ||
                input > count(model.info.contextTokens) ||
                initialOutput > maximum
            )
                invalid();
            started = true;
        } else if (!started) invalid();
        else if (data.type === "message_delta") {
            const usage = fields(data.usage);
            if (
                usage.input_tokens !== undefined ||
                usage.cache_read_input_tokens !== undefined ||
                usage.cache_creation_input_tokens !== undefined ||
                usage.server_tool_use != null
            ) {
                if (anthropicInput(usage) !== input) invalid();
            }
            const output = count(usage.output_tokens);
            if (
                output < initialOutput ||
                output > maximum ||
                (cumulative && output <= count(cumulative.output_tokens))
            )
                invalid();
            if (
                usage.total_tokens !== undefined &&
                count(usage.total_tokens) !== input + output
            )
                invalid();
            cumulative = usage;
        } else if (data.usage != null) invalid();
        else if (data.type === "message_stop") {
            if (!cumulative) invalid();
            settle(cumulative, input, count(cumulative.output_tokens));
            ended = true;
        } else if (
            cumulative ||
            ![
                "content_block_start",
                "content_block_delta",
                "content_block_stop",
            ].includes(String(data.type))
        )
            invalid();
        else if (data.type === "content_block_delta") {
            const part = fields(data.delta);
            delta(
                part.text ??
                    part.partial_json ??
                    part.thinking ??
                    part.signature,
                `block:${count(data.index ?? 0)}`,
            );
        }
    }
    return {
        frame(source: string, event = "") {
            if (source === "[DONE]") {
                if (
                    event ||
                    !stream ||
                    path !== "chat/completions" ||
                    ended ||
                    !result
                )
                    invalid();
                ended = true;
                return "[DONE]";
            }
            const data = parse(source, key);
            accept(data, event);
            trimEnvelope(data);
            if (data.response) trimEnvelope(fields(data.response));
            if (data.message) trimEnvelope(fields(data.message));
            return JSON.stringify(data);
        },
        get terminal() {
            return !stream || ended;
        },
        finish() {
            if (!result || (stream && !ended)) invalid();
            return result;
        },
    };
}

// Only emit reconstructed JSON/data frames: SSE comments, IDs, retry directives,
// provider headers and arbitrary error bodies are never executor-visible.
export async function forwardGeneration(
    response: Response,
    prepared: Prepared,
    model: ModelView,
    apiKey: string | null,
    write: (chunk: Uint8Array) => Promise<void>,
    signal: AbortSignal,
) {
    if (response.bodyUsed || response.body?.locked) invalid();
    const reader = response.body?.getReader();
    if (!reader) invalid();
    const cancel = () => {
        void reader.cancel().catch(() => {});
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
        signal.throwIfAborted();
        if (response.status !== 200) invalid();
        const usage = meter(prepared, model, apiKey);
        const decoder = new TextDecoder("utf-8", { fatal: true });
        let total = 0,
            pending = "",
            event = "",
            size = 0;
        const lines: string[] = [];
        // The caller delivers the terminal frame only after committing usage.
        // A downstream disconnect cannot undo a completely verified charge.
        let terminal: Uint8Array | undefined;
        async function send(text: string) {
            signal.throwIfAborted();
            if (apiKey && text.includes(apiKey)) invalid();
            const bytes = encoder.encode(text);
            if (usage.terminal) {
                terminal = bytes;
                return;
            }
            await write(bytes);
            signal.throwIfAborted();
        }
        while (true) {
            const { done, value } = await reader.read();
            signal.throwIfAborted();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) invalid();
            const chunk = decoder.decode(value, { stream: true });
            if (!prepared.stream) {
                pending += chunk;
                continue;
            }
            let start = 0;
            for (
                let end = chunk.indexOf("\n");
                end !== -1;
                end = chunk.indexOf("\n", start)
            ) {
                let line = pending + chunk.slice(start, end);
                start = end + 1;
                pending = "";
                size += line.length + 1;
                if (size > maxFrame) invalid();
                if (line.endsWith("\r")) line = line.slice(0, -1);
                if (line.includes("\r")) invalid();
                if (!line) {
                    if (lines.length) {
                        const payload = usage.frame(lines.join("\n"), event);
                        await send(
                            `${event ? `event: ${event}\n` : ""}data: ${payload}\n\n`,
                        );
                        lines.length = 0;
                    } else if (event) invalid();
                    size = 0;
                    event = "";
                } else if (line.startsWith("data:"))
                    lines.push(line.slice(line[5] === " " ? 6 : 5));
                else if (line.startsWith("event:")) {
                    if (event) invalid();
                    event = line.slice(6).trim();
                    if (!/^[.a-z_]+$/.test(event)) invalid();
                } else if (
                    !line.startsWith(":") &&
                    !line.startsWith("id:") &&
                    !line.startsWith("retry:")
                )
                    invalid();
            }
            pending += chunk.slice(start);
            if (size + pending.length > maxFrame) invalid();
        }
        pending += decoder.decode();
        if (!prepared.stream) await send(usage.frame(pending));
        else if (pending || event || lines.length) invalid();
        const receipt = usage.finish();
        if (!terminal) invalid();
        return { receipt, terminal };
    } catch {
        cancel();
        invalid();
    } finally {
        signal.removeEventListener("abort", cancel);
        reader.releaseLock();
    }
}

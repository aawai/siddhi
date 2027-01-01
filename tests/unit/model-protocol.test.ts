import assert from "node:assert/strict";
import test from "node:test";
import type { ModelView } from "../../shared/providers.ts";
import {
    forwardGeneration,
    prepareGeneration,
} from "../../src/models/protocol.ts";
import { Rejection } from "../../src/write.ts";

const yes = { supported: true, source: "manual" } as const;
const unknown = { supported: null, source: "unknown" } as const;
const model: ModelView = {
    id: crypto.randomUUID(),
    providerId: crypto.randomUUID(),
    revision: 1,
    name: "fixture",
    displayName: "fixture",
    enabled: true,
    isDefault: false,
    info: {
        text: yes,
        tools: yes,
        image: unknown,
        vision: unknown,
        contextSource: "manual",
        contextTokens: 4000,
    },
    inputMicrosPerMillion: 100001,
    outputMicrosPerMillion: 200001,
};
const chat = "chat/completions";
const messages = [{ role: "user", content: "请输出" }];
function prepare(
    path: string,
    overrides: Record<string, unknown> = {},
    selection = model,
) {
    return prepareGeneration(
        path === "messages" ? "anthropic" : "openai",
        path,
        {
            model: model.name,
            ...(path === "responses" ? { input: "请输出" } : { messages }),
            ...overrides,
        },
        selection,
        100,
    );
}

test("逐请求核价，输入和输出分别向上取整；零费须明示", () => {
    assert.equal(prepare(chat).estimateMicros, 422);
    assert.equal(
        prepare(chat, { max_completion_tokens: 1 }).estimateMicros,
        402,
    );
    assert.equal(
        prepare(
            chat,
            {},
            { ...model, inputMicrosPerMillion: 0, outputMicrosPerMillion: 0 },
        ).estimateMicros,
        0,
    );
    const large = {
        ...model,
        info: { ...model.info, contextTokens: 100000001 },
        inputMicrosPerMillion: 9999000001,
    };
    assert.equal(
        prepare(chat, {}, large).estimateMicros,
        Number((100000001n * 9999000001n + 999999n) / 1000000n) + 21,
    );
    for (const selection of [
        { ...model, enabled: false },
        { ...model, inputMicrosPerMillion: null },
        { ...model, outputMicrosPerMillion: null },
        {
            ...model,
            info: { ...model.info, contextSource: "unknown" as const },
        },
        { ...model, info: { ...model.info, text: unknown } },
    ])
        assert.throws(() => prepare(chat, {}, selection), Rejection);
});

test("本地工具声明、调用及历史只在工具能力已知时允许，强制禁存及流式用量", () => {
    const call = { name: "write", arguments: '{"text":"内容"}' };
    const chatRequest = {
        stream: true,
        stream_options: { include_usage: false },
        tools: [
            {
                type: "function",
                function: { name: "write", parameters: { type: "object" } },
            },
        ],
        messages: [
            ...messages,
            {
                role: "assistant",
                content: null,
                tool_calls: [{ id: "c", type: "function", function: call }],
            },
            { role: "tool", tool_call_id: "c", content: "ok" },
        ],
    };
    const body = JSON.parse(prepare(chat, chatRequest).body);
    assert.equal(body.max_tokens, 100);
    const reasoning = JSON.parse(
        prepare(chat, { reasoning_effort: "high" }).body,
    );
    assert.equal(reasoning.max_completion_tokens, 100);
    assert.equal(reasoning.max_tokens, undefined);
    assert.deepEqual(body.stream_options, { include_usage: true });
    assert.deepEqual(body.messages, chatRequest.messages);
    const input = [
        {
            role: "developer",
            content: [
                { type: "input_text", text: "see https://example.invalid" },
            ],
        },
        { type: "reasoning", summary: [], encrypted_content: "opaque" },
        { type: "function_call", call_id: "c", ...call },
        {
            type: "function_call_output",
            call_id: "c",
            output: [{ type: "input_text", text: "ok" }],
        },
        {
            type: "custom_tool_call",
            call_id: "d",
            name: "patch",
            input: "text",
        },
        { type: "custom_tool_call_output", call_id: "d", output: "ok" },
    ];
    const response = JSON.parse(
        prepare("responses", {
            store: true,
            reasoning: { effort: "high" },
            input,
            tools: [
                {
                    name: "patch",
                    type: "custom",
                    format: {
                        type: "grammar",
                        syntax: "lark",
                        definition: "start: /.+/",
                    },
                },
            ],
            tool_choice: "auto",
            parallel_tool_calls: true,
            include: ["reasoning.encrypted_content"],
        }).body,
    );
    assert.deepEqual(response.input, input);
    assert.equal(response.store, false);
    assert.equal(response.max_output_tokens, 100);
    const history = [
        ...messages,
        {
            role: "assistant",
            content: [
                {
                    type: "tool_use",
                    id: "c",
                    name: "write",
                    input: { text: "中文" },
                },
            ],
        },
        {
            role: "user",
            content: [
                {
                    type: "tool_result",
                    tool_use_id: "c",
                    content: [{ type: "text", text: "ok" }],
                },
            ],
        },
    ];
    assert.equal(
        JSON.parse(
            prepare("messages", {
                messages: history,
                tools: [{ name: "write", input_schema: { type: "object" } }],
            }).body,
        ).max_tokens,
        100,
    );
    const textOnly = { ...model, info: { ...model.info, tools: unknown } };
    assert.equal(
        prepare("responses", { tools: [] }, textOnly).path,
        "responses",
    );
    assert.throws(() => prepare(chat, chatRequest, textOnly), Rejection);
    assert.throws(() => prepare("responses", { input }, textOnly), Rejection);
    assert.throws(
        () => prepare("messages", { messages: history }, textOnly),
        Rejection,
    );
});

test("拒绝路径、模型、上限、远端引用及额外计费通道", () => {
    assert.throws(
        () =>
            prepareGeneration(
                "anthropic",
                chat,
                { messages, model: model.name },
                model,
                10,
            ),
        Rejection,
    );
    for (const path of ["/messages", "responses?x=1", "models", "batches"])
        assert.throws(() => prepare(path), Rejection);
    for (const body of [
        { model: "other" },
        { stream: "true" },
        { max_tokens: 0 },
        { max_tokens: 101 },
        { max_completion_tokens: 1.5 },
        { max_tokens: 10, max_completion_tokens: 1 },
        { n: 2 },
        { best_of: 2 },
        { extra_body: {} },
        { web_search_options: {} },
        {
            messages: [
                {
                    role: "user",
                    content: [
                        {
                            type: "image_url",
                            image_url: { url: "https://example.invalid" },
                        },
                    ],
                },
            ],
        },
    ])
        assert.throws(() => prepare(chat, body), Rejection);
    for (const body of [
        { max_output_tokens: 101 },
        { background: true },
        { service_tier: "priority" },
        { previous_response_id: "remote" },
        { conversation: "remote" },
        { input: [{ type: "item_reference", id: "external" }] },
        {
            input: [
                {
                    role: "user",
                    content: [{ type: "input_file", file_id: "external" }],
                },
            ],
        },
        { tools: [{ type: "mcp", server_url: "https://example.invalid" }] },
        {
            tools: [
                {
                    type: "function",
                    name: "tool",
                    parameters: { $ref: "https://example.invalid" },
                },
            ],
        },
        { tools: [{ type: "web_search" }] },
    ])
        assert.throws(() => prepare("responses", body), Rejection);
    for (const body of [
        { max_tokens: 101 },
        { mcp_servers: [] },
        { tools: [{ name: "search", type: "web_search_20250305" }] },
        {
            messages: [
                {
                    role: "user",
                    content: [
                        {
                            type: "document",
                            source: {
                                type: "url",
                                url: "https://example.invalid",
                            },
                        },
                    ],
                },
            ],
        },
    ])
        assert.throws(() => prepare("messages", body), Rejection);
});

const secret = "synthetic-key";
const totals = { input_tokens: 10, output_tokens: 5 };
const chatUsage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
const expected = { inputTokens: 10, outputTokens: 5, actualMicros: 4 };
function event(data: Record<string, unknown>) {
    return `${data.type ? `event: ${data.type}\r\n` : ""}data: ${JSON.stringify(data)}\r\n\r\n`;
}
const chatDelta = (content: string) =>
    event({ choices: [{ index: 0, delta: { content } }], usage: null });
const chatFinal = event({ choices: [], usage: chatUsage });
const done = "data: [DONE]\n\n";
const completed = event({
    type: "response.completed",
    response: { status: "completed", usage: totals },
});
const start = event({
    type: "message_start",
    message: { usage: { input_tokens: 10, output_tokens: 1 } },
});
const delta = event({ type: "message_delta", usage: { output_tokens: 5 } });
const stop = event({ type: "message_stop" });
async function forward(
    path: string,
    stream: boolean,
    source: Response | string,
    out: string[] = [],
    signal = new AbortController().signal,
) {
    const { receipt, terminal } = await forwardGeneration(
        typeof source === "string" ? new Response(source) : source,
        prepare(path, { stream }),
        model,
        secret,
        async (chunk) => {
            out.push(new TextDecoder().decode(chunk));
        },
        signal,
    );
    out.push(new TextDecoder().decode(terminal));
    return receipt;
}

test("三种 JSON 响应用真实用量结算，拒绝重复键、负数、错总量、错协议和超额", async () => {
    for (const [path, data] of [
        [chat, { choices: [], usage: chatUsage }],
        ["responses", { status: "completed", usage: totals }],
        ["messages", { type: "message", usage: totals }],
    ] as const)
        assert.deepEqual(
            await forward(path, false, JSON.stringify(data)),
            expected,
        );
    for (const usage of [
        null,
        totals,
        { ...chatUsage, total_tokens: 10 },
        { prompt_tokens: -1, completion_tokens: 2 },
        { prompt_tokens: 10, completion_tokens: 0.1 },
        { prompt_tokens: 4001, completion_tokens: 1 },
        { prompt_tokens: 1, completion_tokens: 101 },
        { prompt_tokens: 0, completion_tokens: 0 },
    ])
        await assert.rejects(
            forward(chat, false, JSON.stringify({ choices: [], usage })),
            Rejection,
        );
    await assert.rejects(
        forward(
            chat,
            false,
            '{"choices":[],"usage":{"prompt_tokens":5000,"prompt_\\u0074okens":1,"completion_tokens":1}}',
        ),
        Rejection,
    );
    await assert.rejects(
        forward(
            "responses",
            false,
            JSON.stringify({ status: "failed", usage: totals }),
        ),
        Rejection,
    );
    await assert.rejects(
        forward(
            "responses",
            false,
            JSON.stringify({
                usage: {
                    ...totals,
                    output_tokens_details: { reasoning_tokens: 6 },
                },
            }),
        ),
        Rejection,
    );
    const out: string[] = [];
    await forward(
        "responses",
        false,
        JSON.stringify({
            usage: totals,
            metadata: { request: "private" },
            instructions: "private",
            provider_details: "private",
            output: [],
        }),
        out,
    );
    assert.deepEqual(JSON.parse(out[0]), { usage: totals, output: [] });
});

test("逐字节 UTF-8、跨包 CRLF、多行数据与三类结束标志；不转发注释或任意 SSE 头", async () => {
    const responseDelta = event({
        type: "response.output_text.delta",
        delta: "中文",
    });
    const block = event({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "中文" },
    });
    for (const [path, source] of [
        [
            chat,
            chatDelta("中文").replace(',"usage"', ',\r\ndata: "usage"') +
                chatFinal +
                done,
        ],
        ["responses", responseDelta + completed],
        ["messages", start + block + delta + stop],
    ]) {
        const bytes = new TextEncoder().encode(
            `: ${secret}\nid: hidden\n\n${source}`,
        );
        let i = 0;
        const response = new Response(
            new ReadableStream({
                pull(controller) {
                    if (i === bytes.length) controller.close();
                    else controller.enqueue(bytes.subarray(i, ++i));
                },
            }),
        );
        const out: string[] = [];
        assert.deepEqual(await forward(path, true, response, out), expected);
        assert.match(out.join(""), /中文/);
        assert.doesNotMatch(out.join(""), /synthetic-key|hidden|�/);
    }
});

test("达到上限或过滤导致零输出也按可核实的用量结算，保留真实完结状态", async () => {
    const capped = {
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        usage: totals,
    };
    const out: string[] = [];
    assert.deepEqual(
        await forward("responses", false, JSON.stringify(capped), out),
        expected,
    );
    assert.deepEqual(JSON.parse(out[0]), capped);
    const zero = { input_tokens: 10, output_tokens: 0 };
    const charge = { inputTokens: 10, outputTokens: 0, actualMicros: 2 };
    const filtered = {
        ...capped,
        incomplete_details: { reason: "content_filter" },
        usage: zero,
    };
    for (const stream of [false, true]) {
        const source = stream
            ? event({ type: "response.incomplete", response: filtered })
            : JSON.stringify(filtered);
        const result: string[] = [];
        assert.deepEqual(
            await forward("responses", stream, source, result),
            charge,
        );
        assert.match(result.join(""), /content_filter/);
    }
    for (const path of ["messages", "responses"])
        await assert.rejects(
            forward(path, false, JSON.stringify({ usage: zero })),
            Rejection,
        );
    await assert.rejects(
        forward(
            "messages",
            false,
            JSON.stringify({ usage: zero, stop_reason: "other" }),
        ),
        Rejection,
    );
    assert.deepEqual(
        await forward(
            "messages",
            false,
            JSON.stringify({ usage: zero, stop_reason: "refusal" }),
        ),
        charge,
    );
    const frame = event({ type: "response.incomplete", response: capped });
    assert.deepEqual(await forward("responses", true, frame), expected);
    for (const invalid of [
        { ...capped, usage: null },
        { ...capped, incomplete_details: { reason: "other" } },
    ])
        await assert.rejects(
            forward("responses", false, JSON.stringify(invalid)),
            Rejection,
        );
    await assert.rejects(
        forward(
            "responses",
            true,
            event({ type: "response.completed", response: capped }),
        ),
        Rejection,
    );
    const blocked = {
        choices: [{ finish_reason: "content_filter" }],
        usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
    };
    assert.deepEqual(await forward(chat, false, JSON.stringify(blocked)), {
        inputTokens: 10,
        outputTokens: 0,
        actualMicros: 2,
    });
    await assert.rejects(
        forward(chat, false, JSON.stringify({ ...blocked, choices: [] })),
        Rejection,
    );
});

test("工具入参和回显 schema 的字段名不是上游诊断，累计消息按末次非回退值结算", async () => {
    const input = { error: "业务分类", warnings: [], usage: "字段说明" };
    const data = {
        type: "message",
        content: [{ type: "tool_use", input }],
        usage: totals,
    };
    assert.deepEqual(
        await forward("messages", false, JSON.stringify(data)),
        expected,
    );
    await assert.rejects(
        forward("messages", false, JSON.stringify({ ...data, error: "诊断" })),
        Rejection,
    );
    const out: string[] = [];
    const created = event({
        type: "response.created",
        response: {
            status: "in_progress",
            tools: [{ parameters: { properties: input } }],
            text: {
                format: { type: "json_schema", schema: { properties: input } },
            },
        },
    });
    assert.deepEqual(
        await forward("responses", true, created + completed, out),
        expected,
    );
    assert.ok(!out.join("").includes("业务分类"));
    const previous = event({
        type: "message_delta",
        usage: { output_tokens: 3 },
    });
    assert.deepEqual(
        await forward("messages", true, start + previous + delta + stop),
        expected,
    );
    await assert.rejects(
        forward("messages", true, start + delta + previous + stop),
        Rejection,
    );
});

test("错误、截断、重复用量、伪事件和断流一律未知；不转发诊断和凭据", async () => {
    for (const [path, source] of [
        [chat, chatFinal],
        [chat, chatDelta("x") + done],
        [chat, chatFinal + chatFinal + done],
        [chat, chatFinal + done + chatDelta("late")],
        ["responses", completed + completed],
        ["responses", completed.slice(0, -2)],
        [
            "responses",
            event({ type: "response.failed", response: { usage: totals } }),
        ],
        ["messages", delta + stop],
        ["messages", start + stop],
        ["messages", start + delta + delta + stop],
        ["messages", start + delta],
        ["messages", start + delta + event({ type: "error" }) + stop],
    ])
        await assert.rejects(forward(path, true, source), Rejection);
    for (const response of [
        new Response(secret, { status: 401 }),
        new Response(event({ error: { message: secret } })),
        new Response(chatDelta(secret).replace("synthetic", "\\u0073ynthetic")),
        new Response(
            chatDelta("synthetic-") + chatDelta("key") + chatFinal + done,
        ),
        new Response("data: " + "x".repeat(2 * 1024 * 1024)),
        new Response(new Uint8Array([255])),
        new Response(
            new ReadableStream({
                start(controller) {
                    controller.error(new Error(secret));
                },
            }),
        ),
    ]) {
        const out: string[] = [];
        await assert.rejects(
            forward(chat, true, response, out),
            (error) =>
                error instanceof Rejection && !String(error).includes(secret),
        );
        assert.ok(!out.join("").includes(secret));
        assert.ok(!out.join("").includes('"content":"key"'));
    }
});

test("写端背压阻止下一帧；断开取消挂起的上游读取且不结算", async () => {
    const signal = new AbortController();
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => {
        resume = resolve;
    });
    let writes = 0,
        cancelled = false;
    const body = new ReadableStream({
        start(controller) {
            controller.enqueue(
                new TextEncoder().encode(chatDelta("a") + chatDelta("b")),
            );
        },
        cancel() {
            cancelled = true;
        },
    });
    const result = forwardGeneration(
        new Response(body),
        prepare(chat, { stream: true }),
        model,
        null,
        async () => {
            if (++writes === 1) await paused;
        },
        signal.signal,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(writes, 1);
    resume();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(writes, 2);
    signal.abort();
    await assert.rejects(result, Rejection);
    assert.equal(cancelled, true);
});

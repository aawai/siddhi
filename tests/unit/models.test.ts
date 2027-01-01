import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import dns from "node:dns/promises";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { isIP } from "node:net";
import { test, type TestContext } from "node:test";
import {
    authorizeOrigin,
    openModel,
    resolveEndpoint,
    type Destination,
} from "../../src/models/transport.ts";
import type { ModelPurpose, OriginPermission } from "../../shared/providers.ts";
import { Rejection } from "../../src/write.ts";

const denied = { code: "MODEL_TARGET" };
const signal = new AbortController().signal;
const key = randomBytes(32).toString("hex");
const catalog = {
    protocol: "openai",
    apiKey: key,
    path: "models",
    signal,
    operationId: randomUUID(),
} as const;

function grant(
    { origin, kind }: Destination,
    purpose: ModelPurpose,
): OriginPermission {
    return {
        origin,
        kind,
        purpose,
        allow: true,
        plaintext: origin.startsWith("http:"),
    };
}

async function local(t: TestContext, listen: RequestListener) {
    const server = createServer(listen).listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
        server.close();
        server.closeAllConnections();
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return "http://127.0.0.1:" + address.port;
}

async function permit(baseUrl: string, purpose: ModelPurpose = "catalog") {
    const target = await resolveEndpoint(baseUrl, signal);
    return authorizeOrigin(target, purpose, [grant(target, purpose)]);
}

test("S10 拒绝凭据、查询、片段、异常路径与非常规 IP，不触发 DNS", async (t) => {
    const lookup = t.mock.method(dns, "lookup", async () => []);
    for (const value of [
        "ftp://models.example/v1",
        "https://user@models.example/v1",
        "https://@models.example/v1",
        "https://models.example/?token=secret",
        "https://models.example/#section",
        "https://models.example/?",
        "https://models.example/#",
        "http://*.example/",
        "http://models.example:0/",
        "http://models.example:/",
        "http://models.example\\/x",
        "http://models.example/v1/../x",
        "http://models.example/%2e%2e",
        "http://models.example/%2fx",
        "http://models.example//x",
        " https://models.example",
        "http://127.0.0.1.",
        "http://127.1",
        "http://127.00.0.1",
        "http://0x7f000001",
        "http://2130706433",
        "http://%31%32%37.0.0.1",
        "http://[::ffff:127.0.0.1]",
        "http://[::ffff:808:808]",
        "http://[::127.0.0.1]",
        "http://metadata.google.internal",
        "http://instance-data",
        "http://169.254.169.254",
        "http://168.63.129.16",
        "http://100.100.100.200",
        "http://[fd00:ec2::254]",
        "http://[fd20:ce::254]",
        "http://0.0.0.0",
        "http://192.0.2.2",
        "http://198.18.0.1",
        "http://224.0.0.1",
        "http://255.255.255.255",
        "http://[::]",
        "http://[fe80::1]",
        "http://[ff02::1]",
        "http://[64:ff9b::808:808]",
        "http://[2002:7f00:1::]",
        "http://[2001:db8::1]",
    ])
        await assert.rejects(resolveEndpoint(value, signal), denied);
    assert.equal(lookup.mock.callCount(), 0);
});

test("S10 仅公网 HTTPS 默认放行；内网、回环和明文须同源、同用途、同类单独批准", async () => {
    for (const [host, kind] of [
        ["8.8.8.8", "public"],
        ["[2606:4700:4700::1111]", "public"],
        ["10.0.0.2", "private"],
        ["172.31.2.3", "private"],
        ["192.168.0.1", "private"],
        ["[fd12::1]", "private"],
        ["127.0.0.2", "loopback"],
        ["[::1]", "loopback"],
    ] as const) {
        for (const scheme of ["http", "https"]) {
            const target = await resolveEndpoint(
                `${scheme}://${host}:8080/v1`,
                signal,
            );
            assert.equal(target.kind, kind);
            const rule = grant(target, "catalog");
            const authorize = (rules: OriginPermission[]) =>
                authorizeOrigin(target, "catalog", rules);
            assert.throws(() => authorize([{ ...rule, allow: false }]), denied);
            if (scheme === "https" && kind === "public") {
                assert.equal(authorize([]).origin, target.origin);
                continue;
            }
            assert.throws(() => authorize([]), denied);
            for (const origin of [
                "*",
                `${scheme}://${host}`,
                `${scheme}://other.example:8080`,
                `${scheme === "https" ? "http" : "https"}://${host}:8080`,
            ])
                assert.throws(() => authorize([{ ...rule, origin }]), denied);
            for (const purpose of ["probe", "generation"] as const)
                assert.throws(() => authorize([{ ...rule, purpose }]), denied);
            assert.throws(
                () =>
                    authorize([
                        {
                            ...rule,
                            kind: kind === "private" ? "public" : "private",
                        },
                    ]),
                denied,
            );
            if (scheme === "http")
                assert.throws(
                    () => authorize([{ ...rule, plaintext: false }]),
                    denied,
                );
            assert.equal(authorize([rule]).origin, target.origin);
            assert.throws(() => authorize([rule]), denied);
        }
    }
});

test("S10 逐次解析所有候选，拒绝混合网络、元数据和变更后的旧许可", async (t) => {
    let addresses = ["10.1.0.1", "fd20::3"];
    t.mock.method(dns, "lookup", async () =>
        addresses.map((address) => ({ address, family: isIP(address) })),
    );
    const base = "https://Models.Example:443/v1/";
    const first = await resolveEndpoint(base, signal);
    assert.equal(first.origin, "https://models.example");
    const rule = grant(first, "probe");
    assert.equal(authorizeOrigin(first, "probe", [rule]).kind, "private");
    addresses = ["127.0.0.1"];
    const rebound = await resolveEndpoint(base, signal);
    assert.throws(() => authorizeOrigin(rebound, "probe", [rule]), denied);
    assert.throws(() => authorizeOrigin({ ...first }, "probe", [rule]), denied);
    for (addresses of [
        [],
        ["8.8.8.8", "10.0.0.1"],
        ["127.0.0.1", "fd00::2"],
        ["10.0.0.1", "169.254.169.254"],
        ["8.8.8.8", "::ffff:808:808"],
    ])
        await assert.rejects(resolveEndpoint(base, signal), denied);
});

test("S10 清单保留前缀，拒绝换端口、重定向、非成功状态和超限响应，错误不含密钥", async (t) => {
    let otherCalls = 0;
    const other = await local(t, (_req, res) => {
        otherCalls++;
        res.end();
    });
    const calls: string[] = [];
    const origin = await local(t, (req, res) => {
        calls.push(req.method + " " + req.url);
        assert.ok(req.headers.authorization === "Bearer " + key);
        assert.equal(req.headers["idempotency-key"], catalog.operationId);
        assert.equal(req.headers["content-length"], undefined);
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.setHeader("x-private", key);
        const name = req.url?.split("/")[1];
        if (name === "v1") return res.end('{"data":[{"id":"a-model"}]}');
        if (name === "chunked") {
            res.write("x".repeat(2 * 1024 * 1024));
            return res.end("x");
        }
        if (name === "oversize")
            return res.end("x".repeat(2 * 1024 * 1024 + 1));
        res.writeHead(Number(name), { location: other + "/models" });
        res.end(JSON.stringify({ error: key }));
    });
    const attempt = async (prefix: string) =>
        openModel(await permit(origin + "/" + prefix), catalog);
    const otherTarget = await resolveEndpoint(other, signal);
    assert.throws(
        () =>
            authorizeOrigin(otherTarget, "catalog", [
                { ...grant(otherTarget, "catalog"), origin },
            ]),
        denied,
    );
    const response = await attempt("v1/");
    assert.deepEqual(
        [...response.headers],
        [["content-type", "application/json"]],
    );
    assert.deepEqual(await response.json(), { data: [{ id: "a-model" }] });
    const errors = {
        301: "MODEL_REDIRECT",
        307: "MODEL_REDIRECT",
        401: "MODEL_AUTH",
        403: "MODEL_AUTH",
        404: "MODEL_UNSUPPORTED",
        504: "MODEL_TIMEOUT",
        500: "MODEL_FAILED",
        oversize: "MODEL_LIMIT",
        chunked: "MODEL_LIMIT",
    };
    for (const [prefix, code] of Object.entries(errors)) {
        await assert.rejects(
            async () => (await attempt(prefix)).text(),
            (error) => {
                assert.ok(error instanceof Rejection);
                assert.equal(error.code, code);
                assert.ok(
                    !error.message.includes(key) &&
                        !JSON.stringify(error).includes(key),
                );
                return true;
            },
        );
    }
    assert.equal(otherCalls, 0);
    assert.deepEqual(
        calls,
        ["v1", ...Object.keys(errors)].map((name) => `GET /${name}/models`),
    );
});

test("S10 生成仅允许匹配的协议与路径，授权不可复制或重用，匿名不附加密钥", async (t) => {
    const calls: string[] = [];
    const body = '{"model":"local"}';
    const origin = await local(t, async (req, res) => {
        calls.push(`${req.method} ${req.url}`);
        const anthropic = req.url === "/api/v1/messages";
        assert.ok(req.headers["x-api-key"] === (anthropic ? key : undefined));
        assert.ok(
            req.headers.authorization ===
                (req.url === "/api/v1/responses" ? "Bearer " + key : undefined),
        );
        assert.equal(
            req.headers["anthropic-version"],
            anthropic ? "2023-06-01" : undefined,
        );
        assert.equal(req.headers["content-type"], "application/json");
        assert.equal(req.headers["idempotency-key"], catalog.operationId);
        let received = "";
        for await (const data of req) received += data;
        assert.equal(received, body);
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    const base = origin + "/api/v1";
    const generation = { ...catalog, body, path: "responses" } as const;
    await assert.rejects(
        async () => openModel(await permit(base), generation),
        denied,
    );
    await assert.rejects(
        async () =>
            openModel(await permit(base, "probe"), { ...catalog, body }),
        denied,
    );
    await assert.rejects(
        async () =>
            openModel(await permit(base, "generation"), {
                ...generation,
                protocol: "anthropic",
            }),
        denied,
    );
    await assert.rejects(
        async () =>
            openModel(await permit(base, "generation"), {
                ...generation,
                path: "../models" as "responses",
            }),
        denied,
    );
    for (const request of [
        generation,
        { ...generation, path: "messages", protocol: "anthropic" },
        { ...generation, path: "chat/completions", apiKey: null },
    ] as const) {
        const target = await permit(base, "generation");
        assert.throws(() => openModel({ ...target }, request), denied);
        const reply = openModel(target, request);
        assert.throws(() => openModel(target, request), denied);
        assert.equal(await (await reply).text(), "{}");
        assert.ok(!JSON.stringify(target).includes(key));
    }
    assert.deepEqual(calls, [
        "POST /api/v1/responses",
        "POST /api/v1/messages",
        "POST /api/v1/chat/completions",
    ]);
});

test("S10 已中断不发出，流中断、取消或断线立即关闭连接", async (t) => {
    for (const mode of ["abort", "cancel", "disconnect"]) {
        const ac = new AbortController();
        const closed = new AbortController();
        let count = 0;
        const origin = await local(t, (_req, res) => {
            count++;
            res.once("close", () => closed.abort());
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write("data: {}\n\n", () => {
                if (mode === "disconnect") res.destroy();
            });
        });
        const request = {
            ...catalog,
            signal: ac.signal,
            path: "responses",
            body: "{}",
        } as const;
        await assert.rejects(
            async () =>
                openModel(await permit(origin, "generation"), {
                    ...request,
                    signal: AbortSignal.abort(key),
                }),
            { code: "MODEL_TIMEOUT" },
        );
        const response = await openModel(
            await permit(origin, "generation"),
            request,
        );
        const reader = response.body!.getReader();
        assert.equal((await reader.read()).done, false);
        if (mode === "cancel") await reader.cancel();
        else {
            if (mode === "abort") ac.abort(key);
            await assert.rejects(reader.read(), {
                code: mode === "abort" ? "MODEL_TIMEOUT" : "MODEL_FAILED",
            });
        }
        if (!closed.signal.aborted)
            await once(closed.signal, "abort", {
                signal: AbortSignal.timeout(2000),
            });
        assert.equal(count, 1);
    }
});

test("S10 等待响应头时中断，不回传取消原因或上游非协议内容", async (t) => {
    const control = new AbortController();
    const origin = await local(t, (req, res) => {
        if (req.url === "/stall/models") {
            control.abort(key);
            return;
        }
        res.writeHead(200, { "content-type": "text/html" }).end(key);
    });
    await assert.rejects(
        openModel(await permit(origin + "/stall"), {
            ...catalog,
            signal: control.signal,
        }),
        { code: "MODEL_TIMEOUT" },
    );
    await assert.rejects(openModel(await permit(origin), catalog), {
        code: "MODEL_FAILED",
    });
});

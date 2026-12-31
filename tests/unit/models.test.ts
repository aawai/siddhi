import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { test, type TestContext } from "node:test";
import { ModelConnection } from "../../src/models/connection.ts";

async function local(t: TestContext, listen: RequestListener) {
    const server = createServer(listen).listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(
        () =>
            new Promise<void>((resolve, reject) =>
                server.close((err) => (err ? reject(err) : resolve())),
            ),
    );
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return "http://127.0.0.1:" + address.port;
}

test("HTTPS is the default; plain HTTP requires an exact administrator origin", () => {
    const key = randomBytes(32).toString("hex");
    assert.equal(
        new ModelConnection({ baseUrl: "https://models.example/v1" }, key)
            .insecure,
        false,
    );
    for (const baseUrl of [
        "http://models.example:8080/v1",
        "ftp://models.example/v1",
        "https://user@models.example/v1",
        "https://models.example/?token=secret",
        "https://models.example/#section",
    ]) {
        assert.throws(() => new ModelConnection({ baseUrl }, key));
    }
    for (const httpOrigin of [
        "*",
        "http://models.example",
        "https://models.example:8080",
        "http://other.example:8080",
    ]) {
        assert.throws(
            () =>
                new ModelConnection(
                    { baseUrl: "http://models.example:8080/v1", httpOrigin },
                    key,
                ),
        );
    }
});

test("HTTP catalogue uses the original API prefix with no model dispatch or redirect", async (t) => {
    const key = randomBytes(32).toString("hex");
    let otherCalls = 0;
    const other = await local(t, (_req, res) => {
        otherCalls++;
        res.end();
    });
    const calls: string[] = [];
    const origin = await local(t, (req, res) => {
        calls.push(req.method + " " + req.url);
        if (req.headers.authorization !== "Bearer " + key) {
            res.writeHead(401);
            res.end();
            return;
        }
        if (req.url === "/v1/models") {
            res.end(
                JSON.stringify({
                    data: [{ id: "a-model", owned_by: "local" }],
                }),
            );
            return;
        }
        if (req.url === "/redirect/models") {
            res.writeHead(307, { location: other + "/models" });
            res.end();
            return;
        }
        if (req.url === "/too-large/models") {
            res.end("x".repeat(2 * 1024 * 1024 + 1));
            return;
        }
        res.writeHead(401);
        res.end(JSON.stringify({ error: key }));
    });
    const connect = (prefix: string) =>
        new ModelConnection(
            { baseUrl: origin + prefix, httpOrigin: origin },
            key,
        );
    assert.deepEqual(await connect("/v1/").list(), ["a-model"]);
    await assert.rejects(connect("/redirect").list(), /重定向/);
    assert.equal(otherCalls, 0);
    await assert.rejects(connect("/too-large").list(), /2 MiB/);
    await assert.rejects(connect("/denied").list(), {
        message: "模型目录请求失败：HTTP 401",
    });
    assert.deepEqual(calls, [
        "GET /v1/models",
        "GET /redirect/models",
        "GET /too-large/models",
        "GET /denied/models",
    ]);
    assert.equal(JSON.stringify(connect("/v1")).includes(key), false);
});

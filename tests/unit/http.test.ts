import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { apiError, health, readiness } from "../../shared/http.ts";
import { createApp } from "../../src/app.ts";
import { listen } from "../../src/server.ts";

test("readiness fails closed while health remains live; errors and logs correlate without request data", async () => {
    let available = false;
    const records: string[] = [];
    const app = createApp({
        apiOnly: true,
        ready: () => available,
        log: (record) => records.push(JSON.stringify(record)),
    });
    health.parse(await (await app.request("/api/health")).json());
    const offline = await app.request("/api/ready");
    assert.equal(offline.status, 503);
    assert.equal(readiness.parse(await offline.json()).status, "unavailable");
    const res = await app.request("/api/v1/items?token=private", {
        method: "POST",
        body: "private",
    });
    assert.equal(res.status, 503);
    const { error } = apiError.parse(await res.json());
    assert.equal(error.code, "NOT_READY");
    assert.equal(error.requestId, res.headers.get("x-request-id"));
    assert.equal(JSON.parse(records.at(-1)!).requestId, error.requestId);
    assert.doesNotMatch(records.join(""), /private/);
    available = true;
    assert.equal(
        readiness.parse(await (await app.request("/api/ready")).json()).status,
        "ready",
    );
    assert.equal(
        (await app.request("/", { headers: { accept: "text/html" } })).status,
        404,
    );
});

test("only page navigations receive the SPA; files, unknown APIs and mutations keep their semantics", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "siddhi-static-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, "index.html"), "<main>workspace</main>");
    await writeFile(join(root, "bundle.js"), "const app = true;");
    const app = createApp({ root, log: () => {} });
    const headers = { accept: "text/html,application/xhtml+xml" };
    assert.equal(
        await (await app.request("/items/123", { headers })).text(),
        "<main>workspace</main>",
    );
    assert.equal(
        await (await app.request("/bundle.js")).text(),
        "const app = true;",
    );
    for (const url of [
        "/api",
        "/api/unknown",
        "/api/v1/missing",
        "/assets/missing",
        "/lost.js",
        "/missing%2Ecss",
    ]) {
        const response = await app.request(url, { headers });
        assert.equal(response.status, 404, url);
        assert.doesNotMatch(await response.text(), /workspace/);
    }
    for (const method of ["POST", "PATCH", "DELETE"]) {
        assert.equal(
            (await app.request("/items/123", { method, headers })).status,
            404,
        );
    }
    for (const accept of ["*/*", "application/json", "text/html;q=0"]) {
        assert.equal(
            (await app.request("/items/123", { headers: { accept } })).status,
            404,
        );
    }
    assert.equal(
        (
            await app.request("/items/123", {
                headers: { ...headers, "sec-fetch-mode": "cors" },
            })
        ).status,
        404,
    );
});

test("draining stops HTTP traffic and releases the actual listening port", async () => {
    const instance = await listen({ port: 0, apiOnly: true, log: () => {} });
    const endpoint = "http://127.0.0.1:" + instance.port;
    try {
        assert.equal((await fetch(endpoint + "/api/health")).status, 200);
    } finally {
        await instance.stop();
    }
    const probe = createServer().listen(instance.port, "127.0.0.1");
    await once(probe, "listening");
    probe.close();
});

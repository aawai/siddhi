import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { database } from "../support/database.ts";
import { threePeople } from "../support/identity.ts";
import { modelDirectory, exitHistory } from "../../shared/providers.ts";

const id = () => crypto.randomUUID();
test("S10 清单、探测、生成互不授权，换源不迁移明文许可；关闭及旧请求重放无新增出站", async (t) => {
    const db = await database(t);
    const { a, b, workspaceId } = await threePeople(t, db);
    const key = randomBytes(24).toString("hex");
    const calls: string[] = [];
    let status = 200;
    const endpoint = async () => {
        const server = createServer((req, res) => {
            calls.push(req.method + " " + req.url);
            if (
                req.headers.authorization !== "Bearer " + key ||
                req.headers.cookie ||
                req.headers["content-length"]
            ) {
                res.writeHead(401).end();
                return;
            }
            res.writeHead(status, { "Content-Type": "application/json" });
            res.end(
                JSON.stringify(
                    status === 200
                        ? {
                              data: [
                                  { id: "local-alpha", context_length: 8192 },
                              ],
                          }
                        : { error: key },
                ),
            );
        }).listen(0, "127.0.0.1");
        await once(server, "listening");
        t.after(() => {
            server.close();
            server.closeAllConnections();
        });
        const addr = server.address();
        assert.ok(addr && typeof addr !== "string");
        return "http://127.0.0.1:" + addr.port;
    };
    const origin = await endpoint(),
        other = await endpoint();
    const root = "/workspaces/" + workspaceId + "/ai";
    const directory = async () => modelDirectory.parse(await a.read(root));
    const change = {
        providerId: null,
        revision: 0,
        operationId: id(),
        baseUrl: origin + "/api/v1/",
        name: "隔离模型",
        protocol: "openai",
        enabled: true,
        key,
    };
    assert.equal((await b.send(root)).status, 403);
    assert.equal((await b.post(root + "/providers", change)).status, 403);
    const saved = await a.write(root + "/providers", change);
    const view = await directory();
    assert.equal(view.enabled, false);
    assert.equal(view.providers[0].credential, "configured");
    assert.equal(JSON.stringify(view).includes(key), false);
    const check = (generation: number, purpose = "catalog", revision = 1) => ({
        operationId: id(),
        providerId: saved.id,
        providerRevision: revision,
        generation,
        purpose,
    });
    const post = (data: object) => a.post(root + "/catalog", data);
    const failure = async (data: object, code: string) => {
        const r = await post(data);
        assert.equal(r.ok, false);
        const value = await r.text();
        assert.ok(!value.includes(key));
        assert.equal(JSON.parse(value).error.code, code);
    };
    const control = async (enabled: boolean) => {
        const { generation } = await directory();
        await a.write(root + "/control", {
            operationId: id(),
            generation,
            enabled,
        });
        return (await directory()).generation;
    };
    await failure(check(view.generation), "AI_DISABLED");
    const active = await control(true);
    await failure(check(active), "MODEL_TARGET");
    const allow = {
        operationId: id(),
        origin,
        kind: "loopback",
        purpose: "catalog",
        allow: true,
        plaintext: true,
    };
    assert.equal(
        (await a.post(root + "/origins", { ...allow, plaintext: false })).ok,
        false,
    );
    await a.write(root + "/origins", allow);
    await failure(check(active, "probe"), "MODEL_TARGET");
    assert.deepEqual(calls, []);
    // An older installation could have committed a dispatch without an
    // intent or a successful directory update. Do not send it a second time.
    const historical = check(active);
    await db.pool.query(
        "insert into model_exits(workspace_id,operation_id,generation,provider_id,purpose,event) values($1,$2,$3,$4,'catalog','dispatched')",
        [workspaceId, historical.operationId, active, saved.id],
    );
    await failure(historical, "MODEL_REPLAY");
    assert.deepEqual(calls, []);
    const refresh = check(active);
    const receipt = await a.write(root + "/catalog", refresh);
    assert.deepEqual(await a.write(root + "/catalog", refresh), receipt);
    const catalog = await directory();
    assert.equal(catalog.models[0].name, "local-alpha");
    assert.equal(catalog.models[0].info.contextTokens, 8192);
    assert.equal(catalog.models[0].info.tools.supported, null);
    assert.equal(catalog.models[0].enabled, false);
    for (const [http, code] of [
        [401, "MODEL_AUTH"],
        [404, "MODEL_UNSUPPORTED"],
        [307, "MODEL_REDIRECT"],
    ] as const) {
        status = http;
        await failure(check(active), code);
        const retained = await directory();
        assert.deepEqual(retained.models, catalog.models);
        assert.ok(retained.providers[0].lastError);
        assert.ok(!JSON.stringify(retained).includes(key));
    }
    status = 200;
    const endpointChange = {
        ...change,
        operationId: id(),
        providerId: saved.id,
        revision: 1,
        baseUrl: other + "/v1",
        key: undefined,
    };
    await a.write(root + "/providers", endpointChange);
    assert.notEqual((await directory()).providers[0].credential, "configured");
    await a.write(root + "/providers", {
        ...endpointChange,
        key,
        revision: 2,
        operationId: id(),
    });
    await failure(check(active, "catalog", 3), "MODEL_TARGET");
    await control(false);
    const off = await directory();
    await failure(check(off.generation, "probe", 3), "AI_DISABLED");
    await control(true);
    await failure(check(active, "catalog", 3), "AI_GENERATION");
    assert.deepEqual(calls, Array(4).fill("GET /api/v1/models"));
    const events = exitHistory.parse(await a.read(root + "/exits"));
    assert.equal(events.lastClosure?.generation, off.generation);
    assert.equal(events.lastExit?.generation, active);
    assert.ok(
        events.recent.some(
            (e) => e.event === "refused" && e.code === "AI_DISABLED",
        ),
    );
    assert.ok(!JSON.stringify(events).includes(key));
});

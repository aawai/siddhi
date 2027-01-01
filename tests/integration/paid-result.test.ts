import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { z } from "zod";
import {
    meteredArtifact,
    type ArtifactAdapter,
} from "../../src/metering/artifact.ts";
import { transaction } from "../../src/write.ts";
import {
    beginOrder,
    finishOrder,
    reserveOrder,
} from "../../src/metering/orders.ts";
import { toolFixture } from "../support/metering.ts";

test("S10 隔离工具已接单但响应中断，只按原操作核对；首次下载 503，仅重取原文件", async (t) => {
    const { db, account, grant } = await toolFixture(t);
    const input = await grant(8);
    const requests: string[] = [];
    const result = Buffer.from("合成样例：第 20 行校订");
    let created = false,
        unavailable = true;
    const host = createServer((req, res) => {
        requests.push(req.method + " " + req.url);
        if (req.url === "/orders/" + input.operationId) {
            if (req.method === "POST") {
                created = true;
                req.socket.destroy();
                return;
            }
            if (created) {
                res.end(JSON.stringify({ actualMicros: 7, proof: "回执 007" }));
                return;
            }
        }
        if (
            created &&
            req.method === "GET" &&
            req.url === "/files/" + input.operationId
        ) {
            if (unavailable) {
                unavailable = false;
                res.writeHead(503);
                res.end();
                return;
            }
            res.end(result);
            return;
        }
        res.writeHead(404);
        res.end();
    }).listen(0, "127.0.0.1");
    await once(host, "listening");
    t.after(() => {
        host.close();
        host.closeAllConnections();
    });
    const addr = host.address();
    assert.ok(addr && typeof addr !== "string");
    const origin = "http://127.0.0.1:" + addr.port;
    const bill = z.strictObject({ actualMicros: z.int(), proof: z.string() });
    const adapter: ArtifactAdapter<Buffer> = {
        async submit(id, signal) {
            return bill.parse(
                await (
                    await fetch(origin + "/orders/" + id, {
                        method: "POST",
                        signal,
                    })
                ).json(),
            );
        },
        async lookup(id, signal) {
            return bill.parse(
                await (
                    await fetch(origin + "/orders/" + id, { signal })
                ).json(),
            );
        },
        async download(id, signal) {
            const response = await fetch(origin + "/files/" + id, { signal });
            if (!response.ok) {
                await response.body?.cancel();
                throw new Error("下载失败 " + response.status);
            }
            return Buffer.from(await response.arrayBuffer());
        },
    };
    const read = () =>
        meteredArtifact(db, input, adapter, AbortSignal.timeout(5000));
    await assert.rejects(read(), { name: "TypeError" });
    assert.equal((await account()).frozenMicros, 8);
    await assert.rejects(read(), /下载失败 503/);
    assert.equal((await account()).settledMicros, 7);
    assert.deepEqual(await read(), result);
    const snapshot = await account();
    assert.equal(snapshot.remainingMicros, 3);
    assert.equal(snapshot.orders.length, 1);
    assert.deepEqual(
        requests,
        ["POST /orders/", "GET /orders/", "GET /files/", "GET /files/"].map(
            (s) => s + input.operationId,
        ),
    );
});

test("S10 报价低于预估仍按真实报价核对；异常结算转未知，仅查原单", async (t) => {
    const { db, account, grant } = await toolFixture(t, undefined, {
        estimateMicros: 3,
    });
    const input = await grant(2);
    let submit = 0,
        lookup = 0;
    const adapter: ArtifactAdapter<string> = {
        async submit() {
            submit++;
            return { actualMicros: 9, proof: "超出约束" };
        },
        async lookup() {
            lookup++;
            return { actualMicros: 2, proof: "原交易已更正" };
        },
        async download(id) {
            return id;
        },
    };
    const read = () =>
        meteredArtifact(db, input, adapter, AbortSignal.timeout(5000));
    await assert.rejects(read(), { status: 422 });
    assert.equal((await account()).frozenMicros, 2);
    assert.equal(await read(), input.operationId);
    assert.equal(submit, 1);
    assert.equal(lookup, 1);
    assert.equal((await account()).settledMicros, 2);
});

test("S10 出站被拒归还本次预留，重复调用的失败者不能释放已出站的原单", async (t) => {
    const { db, account, grant } = await toolFixture(t, undefined, {
        maxCalls: 1,
    });
    const allowed = await grant(9);
    let submit = 0;
    const adapter: ArtifactAdapter<string> = {
        async submit() {
            submit++;
            return { actualMicros: 7, proof: "上游确认" };
        },
        async lookup() {
            return null;
        },
        async download(id) {
            return id;
        },
    };
    const read = (i: typeof allowed) =>
        meteredArtifact(db, i, adapter, AbortSignal.timeout(5000));
    await assert.rejects(
        read({
            ...allowed,
            operationId: crypto.randomUUID(),
            requestDigest: "2".repeat(64),
        }),
        { status: 409 },
    );
    assert.equal((await account()).remainingMicros, 10);
    assert.equal(submit, 0);
    const race = await Promise.allSettled([read(allowed), read(allowed)]);
    assert.ok(
        race.some(
            (r) => r.status === "fulfilled" && r.value === allowed.operationId,
        ),
    );
    assert.equal(submit, 1);
    assert.equal((await account()).settledMicros, 7);
});

test("S10 预留中取消：仅首个请求能释放原单，重复请求既不能出站也不能取消原单", async (t) => {
    const { db, grant, account } = await toolFixture(t, undefined, {
        maxCalls: 1,
    });
    const input = await grant(8);
    const adapter: ArtifactAdapter<string> = {
        async submit() {
            assert.fail("未经原请求出站");
        },
        async lookup() {
            assert.fail("尚未出站不应查询");
        },
        async download() {
            assert.fail("尚未结算不应下载");
        },
    };
    const cancel = async (intent: typeof input) => {
        const controller = new AbortController();
        const pending = meteredArtifact(db, intent, adapter, controller.signal);
        controller.abort();
        await assert.rejects(pending, { name: "AbortError" });
    };
    await cancel({ ...input, operationId: crypto.randomUUID() });
    assert.equal((await account()).remainingMicros, 10);
    const first = await transaction(db.pool, (c) => reserveOrder(c, db, input));
    await cancel(input);
    assert.equal((await account()).reservedMicros, 8);
    await assert.rejects(
        meteredArtifact(db, input, adapter, AbortSignal.timeout(5000)),
        { code: "ORDER_UNRESOLVED" },
    );
    await transaction(db.pool, (c) => beginOrder(c, db, input));
    await transaction(db.pool, (c) =>
        finishOrder(c, db, first.id, {
            state: "settled",
            actualMicros: 6,
            proof: "原请求回执",
        }),
    );
    assert.equal((await account()).settledMicros, 6);
});

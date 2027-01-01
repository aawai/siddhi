import assert from "node:assert/strict";
import { randomUUID as id } from "node:crypto";
import dns from "node:dns/promises";
import http from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { test } from "node:test";
import { openDatabase } from "../../src/database/instance.ts";
import { listActions } from "../../src/execution/service.ts";
import { reconcileInterrupted } from "../../src/metering/recovery.ts";
import { openChannel } from "../../src/models/channel.ts";
import { generate } from "../../src/models/gateway.ts";
import { authorizeGateway } from "../../src/models/host.ts";
import { abandonHosted } from "../../src/models/control.ts";
import { preflightSandbox, startSandbox } from "../../src/sandbox/runtime.ts";
import { transaction } from "../../src/write.ts";
import { callChannel, modelFixture, sampleBody } from "../support/models.ts";

function latch() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
        resolve = done;
    });
    return { resolve, promise };
}

type Fixture = Awaited<ReturnType<typeof modelFixture>>;
async function restart(f: Fixture, state: string, orders: string[]) {
    const before = await f.directory();
    const count = f.received.length;
    await f.api.stop();
    await f.db.stop();
    const db = await openDatabase(f.db.root);
    try {
        await reconcileInterrupted(db);
        await abandonHosted(db);
        const runs = await db.pool.query(
            "select state from execution_runs order by id",
        );
        const receipts = await db.pool.query(
            "select state from execution_orders order by id",
        );
        const active = await db.pool.query(
            "select generation,enabled from model_controls where workspace_id=$1",
            [f.workspaceId],
        );
        assert.deepEqual(runs.rows, [{ state }]);
        assert.deepEqual(
            receipts.rows,
            orders.map((state) => ({ state })),
        );
        assert.equal(active.rows[0].enabled, before.enabled);
        assert.equal(
            active.rows[0].generation,
            before.generation + Number(before.enabled),
        );
        assert.equal(f.received.length, count);
    } finally {
        await db.stop();
    }
}

test("S10 · a paid sample uses one short-lived channel, one order and the original upstream usage", async (t) => {
    const f = await modelFixture(t, { paid: true });
    const { call, config, pipe, approvalId, lease } = await f.channel();
    await assert.rejects(pipe.activate(lease, approvalId, 32), {
        code: "FORBIDDEN",
    });
    const other = await openChannel(
        f.db,
        f.workspaceId,
        new AbortController().signal,
    );
    try {
        assert.equal(
            (await callChannel(other.gatewaySocket, config.virtualKey)).status,
            403,
        );
        await assert.rejects(other.activate(lease, approvalId, 32), {
            code: "NOT_FOUND",
        });
    } finally {
        await other.close();
    }
    assert.equal(
        (await callChannel(pipe.gatewaySocket, "invalid")).status,
        403,
    );
    for (const path of [
        "/v1/models",
        "/v1/chat/completions?url=test",
        "/v1/responses/other",
        "/v1/messages",
    ])
        assert.equal((await call({ path })).status, 403);
    for (const headers of [
        { "x-api-key": "other" },
        { cookie: "session=none" },
    ] as Record<string, string>[])
        assert.equal((await call({ headers })).status, 403);
    for (const patch of [
        { model: "other" },
        { max_tokens: 65 },
        { base_url: "http://localhost" },
    ])
        assert.equal(
            (await call({ body: { ...sampleBody, ...patch } })).status,
            422,
        );
    assert.equal(f.received.length, 0);
    const headers = {
        "idempotency-key": "sdk-opaque-operation",
        "x-origin": "untrusted",
    };
    const result = await call({ headers });
    assert.equal(result.status, 200, result.text);
    assert.equal(JSON.parse(result.text).choices[0].message.content, "好");
    assert.equal(
        JSON.parse((await call({ headers })).text).error.code,
        "MODEL_REPLAY",
    );
    assert.equal(
        JSON.parse((await call()).text).error.code,
        "BUDGET_EXHAUSTED",
    );
    assert.equal(f.received.length, 1);
    const [upstream] = f.received;
    assert.equal(upstream.authorized, true);
    assert.equal(upstream.path, "/v1/chat/completions");
    assert.deepEqual(JSON.parse(upstream.body), {
        ...sampleBody,
        max_tokens: 64,
    });
    const account = await f.account();
    const events = await f.exits();
    assert.equal(account.orders.length, 1);
    const [order] = account.orders;
    assert.equal(order.operationId, upstream.id);
    assert.equal(events.lastExit?.operationId, order.operationId);
    assert.equal(order.state, "settled");
    assert.equal(order.actualMicros, 13);
    assert.deepEqual(order.usage, { inputTokens: 11, outputTokens: 2 });
    assert.equal(account.remainingMicros, 8287);
    const journal = await readFile(f.db.root + "/journal/orders.jsonl", "utf8");
    assert.deepEqual(
        journal
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line).state),
        ["reserved", "sent", "settled"],
    );
    const audit = await f.db.pool.query("select * from audit");
    const evidence = JSON.stringify([
        await f.directory(),
        account,
        events,
        journal,
        audit.rows,
        result,
    ]);
    for (const secret of [
        f.provider.key,
        config.virtualKey,
        "sdk-opaque-operation",
        sampleBody.messages[0].content,
    ])
        assert.ok(!evidence.includes(secret));
    await pipe.close();
});

test("S10 · approval is not an origin grant; after explicit permission a sandbox only receives a virtual key", async (t) => {
    const f = await modelFixture(t, { allow: false });
    const { config, call, pipe } = await f.channel();
    assert.equal(JSON.parse((await call()).text).error.code, "MODEL_TARGET");
    assert.equal((await f.account()).orders[0].state, "released");
    assert.equal(f.received.length, 0);
    await f.grant(true);
    const workspace = await mkdtemp("/tmp/siddhi-isolated-");
    t.after(() => rm(workspace, { recursive: true, force: true }));
    const lines: string[] = [];
    const options = {
        ...config,
        workspace,
        deadline: new Date(Date.now() + 15000),
        executable: process.execPath,
        args: [
            "-e",
            `const key=process.env.OPENAI_API_KEY;
        if(!key.startsWith('sk-siddhi-'))process.exit(2);
        fetch(process.env.OPENAI_BASE_URL+'/chat/completions',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+key},body:JSON.stringify(${JSON.stringify(sampleBody)})}).then(r=>r.json()).then(data=>console.log(data.choices[0].message.content))`,
        ],
        onLine: (line: string) => lines.push(line),
    };
    await preflightSandbox(options);
    assert.equal(f.received.length, 0);
    const sandbox = await startSandbox(options);
    assert.deepEqual(await sandbox.stopped, { reason: "exit", code: 0 });
    assert.deepEqual(lines, ["好"]);
    assert.equal(f.received.length, 1);
    assert.equal(f.received[0].authorized, true);
    await f.grant(false);
    assert.equal(config.signal.aborted, true);
    await assert.rejects(config.beforeStart());
    await pipe.close();
});

test("S10 · unknown prices, weak nodes, direct hosted claims and unbounded retries cannot dispatch", async (t) => {
    const f = await modelFixture(t, { unknown: true });
    const { a, plan, space, projectId, flow } = f;
    await assert.rejects(f.enqueue(), { code: "INVALID_TRANSITION" });
    assert.equal(
        (
            await a.post(space + "/execution/nodes", {
                operationId: id(),
                name: "不受控",
                kind: "node",
                projectId,
                capabilities: [plan.capability],
                expiresAt: new Date(Date.now() + 60000).toISOString(),
            })
        ).ok,
        false,
    );
    assert.equal(
        (await a.post(flow.path + "/execution/actions", plan)).ok,
        false,
    );
    await assert.rejects(
        f.enqueue({
            ...plan,
            operationId: id(),
            limits: { ...plan.limits, budgetMicros: 100, retries: 1 },
        }),
        { code: "INVALID_TRANSITION" },
    );
    assert.equal(f.received.length, 0);
    assert.equal((await f.exits()).lastExit, null);
});

test("S10 · a lease expiring while the send is committed never becomes the last dispatch", async (t) => {
    const f = await modelFixture(t, { paid: true });
    const { call, pipe, lease } = await f.channel();
    // The guarded UPDATE succeeded but fsync/commit has not returned yet.
    // Only this disposable DB waits, exactly until its own lease expires.
    await f.db.pool
        .query(`create function hold_send() returns trigger language plpgsql as $$
        begin
            perform pg_sleep_until((select expires_at+interval '10 milliseconds' from execution_runs where id=new.run_id));
            return new;
        end $$;
        create trigger hold_send after update on execution_orders for each row when (new.state='sent') execute function hold_send()`);
    await f.db.pool.query(
        "update execution_runs set expires_at=clock_timestamp()+interval '2 seconds' where id=$1",
        [lease.runId],
    );
    const reply = await call();
    assert.equal(JSON.parse(reply.text).error.code, "MODEL_EXPIRED");
    await pipe.close();
    const receipt = await f.exits();
    assert.equal(receipt.lastExit, null);
    assert.deepEqual(
        receipt.recent.map((item) => item.event),
        ["cancelled", "enabled"],
    );
    const account = await f.account();
    assert.equal(account.orders[0].state, "released");
    assert.equal(account.remainingMicros, 8300);
    assert.equal(f.received.length, 0);
});

test("S10 · failure before transport handoff releases the order and cancels only its own intent", async (t) => {
    const f = await modelFixture(t, { paid: true });
    const { lease, approvalId } = await f.claim();
    const permission = await transaction(f.db.pool, (c) =>
        authorizeGateway(c, lease, approvalId, 64),
    );
    const operationId = id();
    const fault = t.mock.method(http, "request", () => {
        throw new Error("cannot allocate transport");
    });
    try {
        await assert.rejects(
            generate(f.db, permission, {
                operationId,
                body: sampleBody,
                signal: t.signal,
                path: "chat/completions",
                async write() {
                    assert.fail("unexpected response");
                },
            }),
            { code: "MODEL_FAILED" },
        );
    } finally {
        fault.mock.restore();
    }
    const events = await f.exits();
    assert.equal(events.lastExit, null);
    assert.deepEqual(
        events.recent
            .filter((e) => e.operationId === operationId)
            .map((e) => e.event),
        ["cancelled"],
    );
    assert.equal((await f.account()).orders[0].state, "released");
    assert.equal(f.received.length, 0);
});

test("S10 · an unconfirmed send remains visible after a refused replay", async (t) => {
    const f = await modelFixture(t, { paid: true });
    const { call, pipe } = await f.channel();
    await f.db.pool
        .query(`create function lose_receipt() returns trigger language plpgsql as $$
        begin return null; end $$;
        create trigger lose_receipt before insert on model_exits for each row when (new.event='dispatched') execute function lose_receipt()`);
    const headers = { "idempotency-key": "lost-dispatch-receipt" };
    assert.notEqual((await call({ headers })).status, 200);
    assert.equal(
        JSON.parse((await call({ headers })).text).error.code,
        "MODEL_REPLAY",
    );
    await pipe.close();
    const events = await f.exits();
    const [order] = (await f.account()).orders;
    assert.equal(order.state, "unknown");
    assert.equal(events.lastExit, null);
    assert.deepEqual(
        events.recent
            .filter((e) => e.operationId === order.operationId)
            .map((e) => e.event),
        ["refused", "permitted"],
    );
    assert.ok(f.received.length <= 1);
});

test("S10 · terminal delivery failure cannot freeze an already verified upstream charge", async (t) => {
    const f = await modelFixture(t, { paid: true });
    const { lease, approvalId } = await f.claim();
    const permission = await transaction(f.db.pool, (c) =>
        authorizeGateway(c, lease, approvalId, 64),
    );
    const operationId = id();
    const generateOnce = () =>
        generate(f.db, permission, {
            operationId,
            signal: t.signal,
            body: sampleBody,
            path: "chat/completions",
            async write() {
                throw new Error("closed downstream");
            },
        });
    await assert.rejects(generateOnce(), { code: "MODEL_FAILED" });
    await assert.rejects(generateOnce(), { code: "MODEL_REPLAY" });
    const account = await f.account();
    assert.equal(account.orders[0].state, "settled");
    assert.equal(account.frozenMicros, 0);
    assert.equal(account.settledMicros, 13);
    assert.equal(f.received.length, 1);
});

test("S10 · shutdown at queue cancels the old claim across switch-on and a cold restart", async (t) => {
    const f = await modelFixture(t);
    const { principal } = await f.enqueue();
    const queue = () =>
        transaction(f.db.pool, (c) => listActions(c, principal));
    assert.equal((await queue()).length, 1);
    await f.control(false);
    await f.control(true);
    assert.deepEqual(await queue(), []);
    assert.equal(f.received.length, 0);
    assert.equal((await f.exits()).lastExit, null);
    await restart(f, "stopped", []);
});

test("S10 · shutdown between reservation and dispatch releases credit, even across reboot", async (t) => {
    const f = await modelFixture(t, { paid: true, dns: true });
    const { pipe, call } = await f.channel();
    // Pause the real localhost lookup. Resolution is after the durable hold,
    // outside the final dispatch gate and before any connection to the model.
    const lookup = dns.lookup;
    const resolving = latch();
    const resume = latch();
    t.mock.method(
        dns,
        "lookup",
        async (name: string, options: { all: true }) => {
            if (name === "localhost") {
                resolving.resolve();
                await resume.promise;
            }
            return lookup(name, options);
        },
    );
    const request = call().then(
        (value) => value.status,
        () => 0,
    );
    try {
        await Promise.race([
            resolving.promise,
            request.then(() => assert.fail("request ended before lookup")),
        ]);
        const reserved = await f.account();
        assert.equal(reserved.orders[0].state, "reserved");
        assert.equal(reserved.reservedMicros, 8256);
        await f.control(false);
    } finally {
        resume.resolve();
    }
    assert.notEqual(await request, 200);
    await pipe.close();
    const account = await f.account();
    assert.equal(account.orders[0].state, "released");
    assert.equal(account.remainingMicros, 8300);
    const history = await f.exits();
    assert.equal(history.lastExit, null);
    assert.ok(history.lastClosure);
    assert.ok(
        history.recent.some(
            (e) =>
                e.event === "refused" &&
                e.operationId === account.orders[0].operationId,
        ),
    );
    assert.equal(f.received.length, 0);
    await restart(f, "stopping", ["released"]);
});

test("S10 · shutdown aborts a live upstream stream; uncertain settlement survives restart, without a second request", async (t) => {
    const entered = latch();
    const terminated = latch();
    const f = await modelFixture(t, {
        paid: true,
        listen: (_, res) => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.on("close", () => terminated.resolve());
            res.write(
                'data: {"choices":[{"index":0,"delta":{"content":"已开始"}}]}\n\n',
            );
            entered.resolve();
        },
    });
    const { pipe, call, config } = await f.channel();
    const request = call({ body: { ...sampleBody, stream: true } }).then(
        () => false,
        () => true,
    );
    await Promise.race([
        entered.promise,
        request.then(() => assert.fail("no upstream stream")),
    ]);
    const before = await f.exits();
    assert.equal(before.lastExit?.operationId, f.received[0].id);
    assert.equal((await f.account()).orders[0].state, "sent");
    await f.control(false);
    assert.equal(config.signal.aborted, true);
    await Promise.all([terminated.promise, pipe.close()]);
    assert.equal(await request, true);
    const after = await f.exits();
    assert.equal(
        after.lastClosure?.generation,
        before.lastExit!.generation + 1,
    );
    assert.deepEqual(after.lastExit, before.lastExit);
    const account = await f.account();
    assert.equal(account.frozenMicros, 8256);
    assert.equal(account.orders[0].state, "unknown");
    assert.equal(account.orders[0].actualMicros, null);
    assert.equal(f.received.length, 1);
    await restart(f, "stopping", ["unknown"]);
});

test("S10 · changing or disabling a frozen model stops the run, never silently uses another configuration", async (t) => {
    const f = await modelFixture(t);
    const { pipe, config, call } = await f.channel();
    await f.a.write(f.root + "/models", {
        ...f.change,
        modelId: f.model.modelId,
        revision: 1,
        operationId: id(),
        enabled: false,
        isDefault: false,
    });
    assert.equal(config.signal.aborted, true);
    assert.equal((await call()).status, 403);
    await pipe.close();
    assert.equal(f.received.length, 0);
    assert.equal((await f.exits()).lastExit, null);
});

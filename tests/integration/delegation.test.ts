import assert from "node:assert/strict";
import { randomUUID as id } from "node:crypto";
import { EventEmitter, once } from "node:events";
import type { ServerResponse } from "node:http";
import { test } from "node:test";
import { delegationSettings } from "../../shared/delegation.ts";
import { executionOverview } from "../../shared/execution.ts";
import { requireMode } from "../../src/delegation/policy.ts";
import { listActions } from "../../src/execution/service.ts";
import { transaction } from "../../src/write.ts";
import { database } from "../support/database.ts";
import { selection } from "../support/delivery.ts";
import { rejected, threePeople } from "../support/identity.ts";
import { modelFixture, sampleBody } from "../support/models.ts";

type PolicyClient = {
    read(path: string): Promise<unknown>;
    write(path: string, input: unknown): Promise<unknown>;
};

function settings(actor: PolicyClient, resource: string) {
    const path = resource + "/delegation";
    const read = async () => delegationSettings.parse(await actor.read(path));
    const change = async (ceiling: number | null, defaultMode?: number) => ({
        operationId: id(),
        token: (await read()).token,
        ceiling,
        defaultMode,
    });
    const save = async (ceiling: number | null, defaultMode?: number) =>
        actor.write(path, await change(ceiling, defaultMode));
    return { path, read, change, save };
}

test("S11 · workspace, project and item authority are independent and private boundaries apply to both verbs", async (t) => {
    const db = await database(t);
    const f = await threePeople(t, db);
    const { a, b, c, workspaceId, projectId } = f;
    const workspace = settings(a, "/workspaces/" + workspaceId);
    const project = settings(a, "/projects/" + projectId);
    const { id: itemId } = await b.write("/items", {
        ...f.scope,
        operationId: id(),
        title: "独立选择委托范围",
    });
    const item = settings(b, "/items/" + itemId);
    const initial = await item.read();
    assert.equal(initial.aiEnabled, false);
    assert.equal(initial.effectiveCeiling, 0);
    assert.equal(initial.effectiveDefault, 0);
    assert.equal(initial.workspaceCeiling, 1);
    assert.equal(initial.projectCeiling, 1);
    assert.equal(initial.projectDefault, 1);
    assert.equal(initial.itemCeiling, null);
    assert.equal(initial.editable, true);
    assert.equal(
        delegationSettings.parse(await a.read(item.path)).editable,
        false,
    );
    await rejected(
        await f.api.client().send(item.path),
        401,
        "SIGN_IN_REQUIRED",
    );
    await rejected(
        await b.post(workspace.path, await workspace.change(2)),
        403,
        "FORBIDDEN",
    );
    await rejected(
        await b.post(project.path, await project.change(1, 0)),
        403,
        "FORBIDDEN",
    );
    await rejected(
        await a.post(item.path, await item.change(0)),
        403,
        "FORBIDDEN",
    );
    await rejected(await c.send(project.path), 404, "NOT_FOUND");
    await rejected(await c.send(item.path), 404, "NOT_FOUND");
    await rejected(
        await c.post(item.path, await item.change(0)),
        404,
        "NOT_FOUND",
    );
    await rejected(
        await b.post(item.path, { ...(await item.change(0)), enabled: true }),
        400,
        "INVALID_INPUT",
    );
    await rejected(
        await a.post(workspace.path, await workspace.change(5)),
        400,
        "INVALID_INPUT",
    );
    await rejected(
        await a.post(project.path, await project.change(2, 1)),
        422,
        "INVALID_TRANSITION",
    );
    await rejected(
        await a.post(project.path, await project.change(0, 1)),
        422,
        "INVALID_TRANSITION",
    );
    await rejected(
        await b.post(item.path, await item.change(2)),
        422,
        "INVALID_TRANSITION",
    );
    const first = await item.change(0);
    const receipt = await b.write(item.path, first);
    assert.deepEqual(await b.write(item.path, first), receipt);
    await rejected(
        await b.post(item.path, { ...first, ceiling: 1 }),
        409,
        "IDEMPOTENCY_CONFLICT",
    );
    await item.save(null);
    await rejected(
        await b.post(item.path, { ...first, operationId: id() }),
        409,
        "MODE_CHANGED",
    );
    const before = await workspace.read();
    const results = await Promise.all(
        [2, 4].map((ceiling) =>
            a.post(workspace.path, {
                operationId: id(),
                token: before.token,
                ceiling,
            }),
        ),
    );
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    assert.equal((await item.read()).effectiveCeiling, 0);
});

test("S11 · an explicit action cannot exceed any parent or reuse a stale preview after a round trip", async (t) => {
    const f = await modelFixture(t);
    const workspace = settings(f.a, f.space);
    const project = settings(f.a, "/projects/" + f.projectId);
    const item = settings(f.a, f.flow.path);
    const target = await f.flow.read();
    const check = (level: number, token: string) =>
        transaction(f.db.pool, (client) =>
            requireMode(client, target, level, token),
        );
    const first = await item.read();
    assert.equal(first.effectiveDefault, 1);
    assert.equal(first.effectiveCeiling, 1);
    await workspace.save(4);
    assert.equal((await item.read()).effectiveCeiling, 1);
    await project.save(4, 2);
    const expanded = await item.read();
    assert.equal(expanded.effectiveDefault, 2);
    for (let level = 0; level <= 4; level++) await check(level, expanded.token);
    await item.save(1);
    const limited = await item.read();
    assert.equal(limited.effectiveDefault, 1);
    await assert.rejects(check(2, limited.token), { code: "MODE_LIMIT" });
    await item.save(null);
    await assert.rejects(check(4, expanded.token), { code: "MODE_CHANGED" });
    const stale = await item.change(2);
    await workspace.save(0);
    await rejected(await f.a.post(item.path, stale), 409, "MODE_CHANGED");
    const closed = await item.read();
    assert.equal(closed.effectiveCeiling, 0);
    assert.equal(closed.projectCeiling, 4);
    await assert.rejects(f.enqueue(), { code: "MODE_LIMIT" });
    await check(0, closed.token);
    assert.deepEqual(f.received, []);
});

test("S11 · concurrent admission and project withdrawal leave neither queued nor dependency-waiting work to resume", async (t) => {
    const f = await modelFixture(t);
    const project = settings(f.a, "/projects/" + f.projectId);
    const { action, principal } = await f.enqueue();
    const dependent = { ...f.plan, operationId: id(), dependsOn: [action.id] };
    const cut = await project.change(0, 0);
    await Promise.all([f.enqueue(dependent), f.a.write(project.path, cut)]);
    await project.save(1, 1);
    const overview = executionOverview.parse(
        await f.a.read(f.flow.path + "/execution"),
    );
    assert.deepEqual(
        overview.actions.map((a) => a.state),
        ["stopped", "stopped"],
    );
    assert.deepEqual(
        await transaction(f.db.pool, (client) =>
            listActions(client, principal),
        ),
        [],
    );
    assert.deepEqual(f.received, []);
});

test(
    "S11 · only a matching reduction interrupts a live stream, and restoring the limit cannot rearm its grant",
    { timeout: 30000 },
    async (t) => {
        const upstreamEvents = new EventEmitter();
        const stream = once(upstreamEvents, "started").then(
            ([response]) => response as ServerResponse,
        );
        const f = await modelFixture(t, {
            listen(_, response) {
                response.writeHead(200, {
                    "content-type": "text/event-stream",
                });
                response.write(
                    'data: {"choices":[{"index":0,"delta":{"content":"开始"}}]}\n\n',
                );
                upstreamEvents.emit("started", response);
            },
        });
        const other = await selection(f, "同项目中不相关的委托");
        const { call, config, lease } = await f.channel();
        const interrupted = call({
            body: { ...sampleBody, stream: true },
        }).then(
            () => false,
            () => true,
        );
        const upstream = await Promise.race([
            stream,
            interrupted.then(() => assert.fail("stream ended before dispatch")),
        ]);
        const closed = once(upstream, "close");
        await settings(f.a, other.path).save(0);
        await settings(f.a, f.space).save(3);
        await settings(f.a, "/projects/" + f.projectId).save(1, 0);
        assert.equal(config.signal.aborted, false);
        assert.equal(upstream.destroyed, false);
        const item = settings(f.a, f.flow.path);
        await item.save(0);
        assert.equal(config.signal.aborted, true);
        await closed;
        assert.equal(await interrupted, true);
        await item.save(null);
        const view = executionOverview.parse(
            await f.a.read(f.flow.path + "/execution"),
        );
        const run = view.actions[0].runs[0];
        assert.equal(run.state, "stopping");
        assert.ok(run.authGeneration > lease.authGeneration);
        assert.equal((await call()).status, 403);
        assert.equal(f.received.length, 1);
    },
);

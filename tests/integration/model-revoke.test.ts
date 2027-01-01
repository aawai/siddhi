import assert from "node:assert/strict";
import { randomUUID as id } from "node:crypto";
import { once } from "node:events";
import type { ServerResponse } from "node:http";
import { test } from "node:test";
import { approvalList } from "../../shared/approvals.ts";
import {
    executionDirectory,
    executionOverview,
} from "../../shared/execution.ts";
import { expireRuns, sendEvent } from "../../src/execution/service.ts";
import { openChannel } from "../../src/models/channel.ts";
import { transaction } from "../../src/write.ts";
import { modelFixture, sampleBody } from "../support/models.ts";

for (const cause of [
    "takeback",
    "review",
    "lease expiry",
    "capability disable",
    "origin denial",
]) {
    test(
        `S10 · ${cause} interrupts a live hosted stream and leaves usage unknown`,
        { timeout: 30000 },
        async (t) => {
            let started!: (response: ServerResponse) => void;
            const stream = new Promise<ServerResponse>((resolve) => {
                started = resolve;
            });
            const f = await modelFixture(t, {
                paid: true,
                listen(_, res) {
                    res.writeHead(200, { "content-type": "text/event-stream" });
                    res.write(
                        'data: {"choices":[{"index":0,"delta":{"content":"已开始"}}]}\n\n',
                    );
                    started(res);
                },
            });
            const { pipe, config, call, lease, principal } = await f.channel();
            const path = f.flow.path + "/execution";
            const run = async () => {
                const { actions } = executionOverview.parse(
                    await f.a.read(path),
                );
                const current = actions[0].runs[0];
                assert.equal(current.id, lease.runId);
                return current;
            };
            const interrupted = call({
                body: { ...sampleBody, stream: true },
            }).then(
                () => false,
                () => true,
            );
            const upstream = await Promise.race([
                stream,
                interrupted.then(() =>
                    assert.fail("stream ended before reaching upstream"),
                ),
            ]);
            const closed = once(upstream, "close");
            const before = (await f.exits()).lastExit;
            assert.equal(before?.operationId, f.received[0].id);
            assert.equal((await f.account()).orders[0].state, "sent");
            switch (cause) {
                case "review":
                    await transaction(f.db.pool, (c) =>
                        sendEvent(c, principal, {
                            ...lease,
                            eventId: id(),
                            sequence: 1,
                            type: "fail",
                            effects: "none",
                            body: "运行异常",
                        }),
                    );
                    break;
                case "takeback":
                    await f.a.write(
                        path + "/runs/" + lease.runId + "/commands",
                        {
                            operationId: id(),
                            revision: (await run()).revision,
                            type: "takeback",
                            reason: "负责人接回本次行动",
                        },
                    );
                    break;
                case "lease expiry":
                    await f.db.pool.query(
                        "update execution_runs set expires_at=clock_timestamp()-interval '1 second' where id=$1",
                        [lease.runId],
                    );
                    await transaction(f.db.pool, expireRuns);
                    break;
                case "capability disable": {
                    const root = f.space + "/execution";
                    const { capabilities } = executionDirectory.parse(
                        await f.a.read(root),
                    );
                    const capability = capabilities.find(
                        ({ definition }) =>
                            definition.key === f.plan.capability.key &&
                            definition.version === f.plan.capability.version,
                    );
                    assert.ok(capability);
                    await f.a.write(
                        root + "/capabilities/" + capability.id + "/disable",
                        { operationId: id() },
                    );
                    break;
                }
                case "origin denial":
                    await f.a.write(f.root + "/origins", {
                        operationId: id(),
                        origin: new URL(f.provider.baseUrl).origin,
                        kind: "public",
                        purpose: "generation",
                        plaintext: true,
                        allow: false,
                    });
                    await config.beforeStart();
                    assert.equal(config.signal.aborted, false);
                    assert.equal((await f.account()).orders[0].state, "sent");
                    assert.equal(upstream.destroyed, false);
                    await f.grant(false);
                    break;
            }
            assert.equal(config.signal.aborted, true);
            // Observe both disconnects before fixture cleanup can cause either one.
            await closed;
            assert.equal(await interrupted, true);
            assert.equal((await call()).status, 403);
            await pipe.close();
            assert.equal(
                (await run()).state,
                cause === "review" ? "review" : "stopping",
            );
            const account = await f.account();
            assert.equal(account.orders.length, 1);
            assert.equal(account.orders[0].state, "unknown");
            assert.equal(account.orders[0].actualMicros, null);
            assert.ok(account.frozenMicros > 0);
            assert.deepEqual((await f.exits()).lastExit, before);
            assert.equal(f.received.length, 1);
        },
    );
}

test(
    "S10 · a second socket cannot consume another approval for an active run",
    { timeout: 30000 },
    async (t) => {
        const f = await modelFixture(t);
        const { lease, approvalId, call } = await f.channel();
        const path = f.flow.path + "/approvals";
        const approval = async (key: string) => {
            const { approvals } = approvalList.parse(await f.a.read(path));
            const found = approvals.find((entry) => entry.id === key);
            assert.ok(found);
            return found;
        };
        const { bounds } = await approval(approvalId);
        const { id: second } = await f.a.write(path, {
            operationId: id(),
            bounds,
            parameters: { action: "model" },
        });
        assert.notEqual(second, approvalId);
        await f.a.write(path + "/decisions", {
            operationId: id(),
            approvalId: second,
            bounds,
            allow: true,
            reason: "另一次受控调用",
        });
        const approved = await approval(second);
        assert.equal(approved.state, "approved");
        const other = await openChannel(f.db, f.workspaceId, t.signal);
        t.after(other.close);
        await assert.rejects(other.activate(lease, second, 64));
        assert.deepEqual(await approval(second), approved);
        assert.equal((await call()).status, 200);
        assert.equal(f.received.length, 1);
    },
);

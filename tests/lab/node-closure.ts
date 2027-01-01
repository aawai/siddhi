import assert from "node:assert/strict";
import { randomUUID as id } from "node:crypto";
import { readFile, writeFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { connectNode } from "../../scripts/private-node/client.ts";
import type { AvailableAction, ClaimReceipt } from "../../shared/execution.ts";
import type { OrderView } from "../../shared/accounts.ts";
import { createBackup } from "../../src/database/backup.ts";
import { openDatabase, type Database } from "../../src/database/instance.ts";
import { reviewAccess } from "../../src/database/recovery-access.ts";
import { executor } from "../support/external-client.ts";
import { privateFixture } from "../support/private-node.ts";
import {
    account,
    browserClient,
    type threePeople,
} from "../support/identity.ts";
import { installation } from "../recovery/installation.ts";
import { resumeReviewed } from "../support/recover.ts";
import { modelDirectory, exitHistory } from "../../shared/providers.ts";
import { executionOverview } from "../../shared/execution.ts";
import { accountView } from "../../shared/accounts.ts";

// Run on the *same* installation, project, listener and user accounts as both
// agents. Back up a live, waiting lease before any inference is dispatched.
export async function beginClosure(
    t: TestContext,
    db: Database,
    people: Awaited<ReturnType<typeof threePeople>>,
) {
    const { f, credential, root } = await privateFixture(t, { db, people });
    const { call } = executor(people.api.origin, f.node.token!);
    const node = await connectNode(credential);
    const [{ actionId, runId, generation, authGeneration }] = await call<
        AvailableAction[]
    >("list_actions", {});
    assert.equal(actionId, f.action.id);
    const command = {
        actionId,
        runId,
        generation,
        authGeneration,
        operationId: id(),
    };
    const claimed = await call<ClaimReceipt>("claim_action", command);
    assert.deepEqual(await node.claim(command), claimed);
    const { lease } = claimed;
    const question = await node.event({
        ...lease,
        type: "ask",
        eventId: id(),
        sequence: 1,
        body: "如何处理本地新编辑？",
    });
    assert.equal(question.state, "waiting");
    const point = await createBackup(db, "manual");
    const reason = "先核对原操作，遇到新编辑保留草稿并显示冲突。";
    await people.a.write(f.runPath(runId) + "/commands", {
        operationId: id(),
        type: "answer",
        revision: question.revision,
        reason,
    });
    const waiting = await node.wait(lease);
    assert.equal(waiting.answered, true);
    await node.event({
        ...lease,
        type: "continue",
        eventId: id(),
        sequence: waiting.sequence + 1,
    });
    const source = join(root, "核对结果.txt"),
        target = join(root, "下载.txt");
    await writeFile(source, reason);
    const file = await node.upload(lease, source, id());
    await node.download(lease, file.id, target);
    assert.equal(await readFile(target, "utf8"), reason);
    const submit = {
        ...lease,
        ...f.flow.candidate(reason),
        attachmentIds: [file.id],
        eventId: id(),
        sequence: (await node.run({ runId })).sequence + 1,
    };
    const receipt = await node.event(submit);
    assert.equal(receipt.state, "submitted");
    assert.deepEqual(await call("send_event", submit), receipt);
    assert.equal((await f.flow.read()).candidates.length, 0);
    await people.a.write(f.root + "/nodes/" + f.node.id + "/disable", {
        operationId: id(),
    });
    await assert.rejects(node.renew(lease), /HTTP 401/);
    return async function restore(orders: OrderView[]) {
        await people.api.stop();
        await db.restore(point.id, true);
        const restored = await openDatabase(db.root);
        try {
            assert.equal(restored.safeMode, true);
            assert.equal(await restored.ready(), false);
            const audit = await reviewAccess(restored);
            assert.ok(audit.execution?.verified);
            assert.ok(
                audit.execution.outcome.disabledNodes.includes(f.node.id),
            );
            assert.equal(audit.execution.outcome.added, orders.length);
            const summary = await restored.pool.query<{
                operationId: string;
                state: string;
                actualMicros: number | null;
            }>(
                'select operation_id as "operationId", state, actual_micros::int as "actualMicros" from execution_orders',
            );
            const expected = new Map(
                orders.map(({ operationId, state, actualMicros }) => [
                    operationId,
                    { state, actualMicros },
                ]),
            );
            assert.equal(summary.rowCount, expected.size);
            for (const { operationId, state, actualMicros } of summary.rows) {
                assert.deepEqual(
                    { state, actualMicros },
                    expected.get(operationId),
                );
                expected.delete(operationId);
            }
            assert.equal(expected.size, 0);
            const frozen = await restored.pool.query(
                "select state from execution_runs where id=$1",
                [runId],
            );
            assert.equal(frozen.rows[0]?.state, "review");
            assert.equal(
                (
                    await restored.pool.query(
                        "select from outbox where generation=$1",
                        [restored.generation],
                    )
                ).rowCount,
                0,
            );
            await resumeReviewed(restored);
            await restored.stop();
            const app = installation(db.root, undefined, root);
            await app.serve("database_ready", async (origin) => {
                const owner = browserClient(origin);
                await owner.write("/login", account("甲"));
                const ai = "/workspaces/" + f.workspaceId + "/ai";
                assert.equal(
                    modelDirectory.parse(await owner.read(ai)).enabled,
                    false,
                );
                assert.equal(
                    exitHistory.parse(await owner.read(ai + "/exits")).lastExit,
                    null,
                );
                assert.equal(
                    accountView.parse(
                        await owner.read(
                            "/workspaces/" +
                                f.workspaceId +
                                "/metering?projectId=" +
                                f.projectId,
                        ),
                    ).orders.length,
                    orders.length,
                );
                const history = executionOverview.parse(
                    await owner.read(f.path),
                );
                assert.equal(history.actions[0].runs[0].state, "review");
                const old = await executor(origin, f.node.token!).send(
                    "/runs/" + runId + "/status",
                );
                assert.equal(old.status, 401);
                await old.body?.cancel();
            });
            const reports = (await readdir(root)).filter((path) =>
                /^server-network-\d+\.json$/.test(path),
            );
            assert.equal(reports.length, 1);
            const { tcpAttempts, modelConnections, unixSockets } = JSON.parse(
                await readFile(join(root, reports[0]), "utf8"),
            );
            assert.ok(unixSockets > 0);
            assert.equal(tcpAttempts, 0);
            assert.equal(modelConnections, 0);
            return {
                restart: app.events,
                tcpAttempts,
                modelConnections,
                crossProtocolSubmission: receipt.state,
                fileDigest: file.digest,
                nodeRevoked: true,
                independentJournalVerified: true,
                ordersRecovered: summary.rowCount,
                awaitingReconciliation: summary.rows.filter(
                    (o) => o.actualMicros === null,
                ).length,
                oldLease: frozen.rows[0].state,
                replayed: 0,
            };
        } finally {
            await restored.stop();
        }
    };
}

import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import pg from "pg";
import {
    branchApproval,
    branchHistory,
    branchRecord,
} from "../../shared/branches.ts";
import type { Receipt } from "../../shared/items.ts";
import type { OrderIntent } from "../../shared/metering.ts";
import type { Database } from "../../src/database/instance.ts";
import { claimAction } from "../../src/execution/service.ts";
import {
    beginOrder,
    finishOrder,
    reserveOrder,
} from "../../src/metering/orders.ts";
import {
    chargeReview,
    reconcileInterrupted,
} from "../../src/metering/recovery.ts";
import { fingerprint, transaction } from "../../src/write.ts";
import { database } from "../support/database.ts";
import { executionFixture } from "../support/execution.ts";
import { localForge } from "../support/m6-e-forge.ts";

const id = () => crypto.randomUUID();

async function settledOrder(t: TestContext, db: Database) {
    const limits = {
        budgetMicros: 20,
        maxCalls: 8,
        maxParallel: 2,
        maxSeconds: 600,
        retries: 1,
    };
    const run = await executionFixture(
        t,
        false,
        {
            capability: {
                permissions: ["read", "tool", "submit"],
                metering: "gateway",
                limits,
            },
            plan: { limits },
            accountLimitMicros: 10,
        },
        db,
    );
    const { a, node, as, action, capability, registration, flow } = run;
    // Polling in the current client records presence, which did not exist on M5.
    // Claim the actual queued run without introducing any M6 tables early.
    const { rows } = await db.pool.query<{
        runId: string;
        generation: number;
        authGeneration: number;
    }>(
        `select id as "runId", generation, auth_generation as "authGeneration" from execution_runs where action_id=$1 and state='queued'`,
        [action.id],
    );
    assert.equal(rows.length, 1);
    const { lease } = await as(node, (c, p) =>
        claimAction(c, p, {
            ...rows[0],
            actionId: action.id,
            operationId: id(),
        }),
    );
    const parameters = {
        action: "paid_tool",
        quoteMicros: 4,
        parametersDigest: fingerprint({ fixture: id() }),
    };
    const bounds = {
        ...lease,
        action: parameters.action,
        target: capability.key,
        version: fingerprint(capability),
        params: fingerprint(parameters),
        maxMicros: parameters.quoteMicros,
        expiresAt: new Date(Date.now() + 45000).toISOString(),
    };
    const approvals = flow.path + "/approvals";
    const approval = await a.write(approvals, {
        operationId: id(),
        bounds,
        parameters,
    });
    await a.write(approvals + "/decisions", {
        operationId: id(),
        approvalId: approval.id,
        bounds,
        allow: true,
        reason: "仅本机合成样例",
    });
    const intent: OrderIntent = {
        ...lease,
        operationId: id(),
        kind: "tool",
        providerId: registration.id,
        model: null,
        estimateMicros: parameters.quoteMicros,
        requestDigest: parameters.parametersDigest,
        approvalId: approval.id,
    };
    const order = await transaction(db.pool, (c) =>
        reserveOrder(c, db, intent),
    );
    await transaction(db.pool, (c) => beginOrder(c, db, intent));
    await transaction(db.pool, (c) =>
        finishOrder(c, db, order.id, {
            state: "settled",
            proof: "本机模拟回执",
            actualMicros: 3,
        }),
    );
    return run;
}

test("S13 · 早期恢复后先升级到计量版结算订单，再升级到建分支版保留可信起点", async (t) => {
    const live = await database(t);
    const { repository, baseline, state } = await localForge(t);
    await live.pool.query("create schema previous");
    const connection = {
        ...live.connection,
        options: "-c search_path=previous",
    };
    const pool = new pg.Pool(connection);
    // This extra pool is not owned by database(t). pg-pool can finish end()
    // before the idle clients have disconnected from the shared cluster.
    const disconnected: Promise<unknown>[] = [];
    pool.on("connect", (client) => {
        disconnected.push(once(client, "end"));
    });
    const db = { ...live, pool, connection, generation: 7 };
    try {
        const lock = await readFile("reylo/reylo.lock", "utf8");
        const files = Array.from(
            lock.matchAll(/^\s*- name: (.+\.sql)$/gm),
            (m) => m[1],
        );
        const last = files.indexOf("20270101082441_backup_destinations.sql");
        assert.ok(last > 0);
        const apply = async (file: string) =>
            pool.query(
                await readFile(join("reylo", "migrations", file), "utf8"),
            );
        for (const file of files.slice(0, last + 1)) {
            await apply(file);
            if (file === "20261231123712_installation.sql")
                await pool.query(
                    "insert into installation(id,generation) values($1,$2)",
                    [db.id, db.generation],
                );
        }
        const proof =
            await pool.query(`select from execution_recovery where epoch=7 and verified and reviewed_at is not null
            and outcome @> '{"legacy":true}' and not (outcome ? 'branchesFrozen') and not exists(select from recoveries where generation=7)`);
        assert.equal(proof.rowCount, 1);
        const { api, a, scope } = await settledOrder(t, db);
        try {
            const before = await chargeReview(db);
            assert.equal(before.verified, true);
            assert.ok(before.sequence);
            assert.deepEqual(before.unknown, []);
            for (const file of files.slice(last + 1)) await apply(file);
            await reconcileInterrupted(db);
            const after = await chargeReview(db);
            assert.equal(after.verified, true);
            assert.equal(after.checksum, before.checksum);
            assert.equal(
                (
                    await pool.query(
                        "select from execution_orders where state='settled' and actual_micros=3",
                    )
                ).rowCount,
                1,
            );
            const item = await a.write<Receipt>("/items", {
                ...scope,
                operationId: id(),
                title: "两次升级后建分支",
            });
            const prefix = `/items/${item.id}/git/checkouts`;
            const checkout = await a.write(prefix, {
                operationId: id(),
                revision: item.revision,
                repository,
                ref: "main",
                paths: { allow: ["src/"], deny: [] },
            });
            const path = `${prefix}/${checkout.id}/branches`;
            assert.equal(
                branchHistory.parse(await a.read(path)).canCreate,
                true,
            );
            const intent = {
                operationId: id(),
                revision: item.revision,
                baseline,
                branch: "fix/staged",
            };
            const approval = branchApproval.parse(await a.write(path, intent));
            const result = branchRecord.parse(
                await a.write(`${path}/${approval.id}/confirm`, {
                    operationId: id(),
                    approval,
                }),
            );
            assert.equal(result.status, "created");
            // A trusted journal cannot substitute for the review of the old restoration.
            await pool.query(
                "update execution_recovery set reviewed_at=null where epoch=7",
            );
            assert.equal(branchHistory.parse(await a.read(path)).frozen, true);
            await pool.query(
                "update execution_recovery set reviewed_at=now() where epoch=7",
            );
            assert.equal(
                branchHistory.parse(await a.read(path)).canCreate,
                true,
            );
            await unlink(join(db.root, "journal", "orders.jsonl"));
            await reconcileInterrupted(db);
            assert.equal(branchHistory.parse(await a.read(path)).frozen, true);
            assert.equal(
                (
                    await a.post(path, {
                        ...intent,
                        operationId: id(),
                        branch: "fix/blocked",
                    })
                ).status,
                422,
            );
            assert.equal(state.writes, 1);
        } finally {
            await api.stop();
        }
    } finally {
        await pool.end();
        await Promise.all(disconnected);
    }
});

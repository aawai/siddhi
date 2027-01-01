import { reconcileInterrupted } from "../../src/metering/recovery.ts";
import { lockBalance } from "../../src/metering/budgets.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { transaction, fingerprint } from "../../src/write.ts";
import { executionFixture } from "../support/execution.ts";
import { rejected } from "../support/identity.ts";
import {
    reserveOrder,
    beginOrder,
    finishOrder,
} from "../../src/metering/orders.ts";
import { accountView } from "../../shared/accounts.ts";
import { type OrderIntent } from "../../shared/metering.ts";
import { receipt } from "../../shared/items.ts";
import { toolFixture } from "../support/metering.ts";
const uuid = () => crypto.randomUUID();

test("S10 预留与出站按版本互斥，出站退款仍消耗一次调用", async (t) => {
    const { a, db, account, root, grant, lease, send, runPath, second } =
        await toolFixture(t, undefined, { maxCalls: 1 });
    const original = await grant(4);
    const reserve = (input: OrderIntent) =>
        transaction(db.pool, (c) => reserveOrder(c, db, input));
    const release = (order: { id: string; revision: number }) =>
        a.post(root + "/resolutions", {
            operationId: uuid(),
            orderId: order.id,
            revision: order.revision,
            resolution: "released",
            actualMicros: 0,
            proof: "已核对原单未收费",
        });
    const cancelled = await reserve(original);
    assert.ok((await release(cancelled)).ok);
    await assert.rejects(
        transaction(db.pool, (c) => beginOrder(c, db, original)),
        { code: "ORDER_STALE" },
    );
    const next = { ...original, operationId: uuid() };
    const pending = await reserve(next);
    await transaction(db.pool, (c) => beginOrder(c, db, next));
    await rejected(await release(pending), 409, "ORDER_STALE");
    await transaction(db.pool, (c) =>
        finishOrder(c, db, pending.id, {
            state: "released",
            proof: "上游退款",
        }),
    );
    assert.equal((await account()).remainingMicros, 10);
    await assert.rejects(reserve({ ...original, operationId: uuid() }), {
        code: "BUDGET_EXHAUSTED",
    });
    const failed = await send({
        ...lease,
        eventId: uuid(),
        sequence: 1,
        type: "fail",
        effects: "none",
        body: "已退款，未产生其他效果",
    });
    for (const change of [
        { type: "retry" },
        { type: "reassign", nodeId: second.id },
    ])
        await rejected(
            await a.post(runPath(lease.runId) + "/commands", {
                ...change,
                revision: failed.revision,
                operationId: uuid(),
                reason: "换用其他执行方式",
            }),
            422,
            "BUDGET_EXHAUSTED",
        );
});

test("S10 行动余额不足一次最低估价，仍可停止但不可重试", async (t) => {
    const { db, grant, lease, send, runPath, a, account } = await toolFixture(
        t,
        undefined,
        { budgetMicros: 8, estimateMicros: 3 },
    );
    const input = await grant(6);
    const order = await transaction(db.pool, (c) => reserveOrder(c, db, input));
    await transaction(db.pool, (c) => beginOrder(c, db, input));
    await transaction(db.pool, (c) =>
        finishOrder(c, db, order.id, {
            state: "settled",
            actualMicros: 6,
            proof: "已扣六微单位",
        }),
    );
    assert.equal((await account()).remainingMicros, 4);
    const failed = await send({
        ...lease,
        eventId: uuid(),
        sequence: 1,
        type: "fail",
        effects: "none",
        body: "已核对费用",
    });
    await rejected(
        await a.post(runPath(lease.runId) + "/commands", {
            revision: failed.revision,
            operationId: uuid(),
            type: "retry",
            reason: "继续处理",
        }),
        422,
        "BUDGET_EXHAUSTED",
    );
});

test("S10 预留等候预算锁期间租约到期，不占额度", async (t) => {
    const { db, grant, workspaceId, account } = await toolFixture(t);
    const input = await grant(5);
    const holder = await db.pool.connect();
    const waiter = await db.pool.connect();
    try {
        await holder.query("begin");
        await lockBalance(holder, workspaceId);
        await waiter.query("begin");
        const { rows } = await waiter.query("select pg_backend_pid() as pid");
        const rejectedOrder = assert.rejects(reserveOrder(waiter, db, input), {
            code: "ORDER_STALE",
        });
        const deadline = performance.now() + 3000;
        while (
            !(
                await holder.query(
                    "select 1 where pg_backend_pid()=any(pg_blocking_pids($1))",
                    [rows[0].pid],
                )
            ).rowCount
        )
            assert.ok(performance.now() < deadline, "未等待预算锁");
        await holder.query(
            "update execution_runs set expires_at=clock_timestamp() where id=$1",
            [input.runId],
        );
        await holder.query("commit");
        await rejectedOrder;
    } finally {
        await holder.query("rollback");
        holder.release();
        await waiter.query("rollback");
        waiter.release();
    }
    assert.deepEqual((await account()).orders, []);
});

test("S10 流水缺失时历史订单全额冻结，账户和行动可显示超过单笔上限的累计额", async (t) => {
    const amount = 600_000_000_000;
    const { db, grant, account, overview, action } = await toolFixture(
        t,
        undefined,
        {
            budgetMicros: amount,
            limitMicros: amount,
        },
    );
    for (let i = 0; i < 2; i++) {
        const input = await grant(amount);
        const order = await transaction(db.pool, (c) =>
            reserveOrder(c, db, input),
        );
        await transaction(db.pool, (c) =>
            finishOrder(c, db, order.id, {
                state: "released",
                proof: "未发出",
            }),
        );
    }
    await db.pool.query(
        "update execution_orders set recovered=true,state='unknown',actual_micros=null where action_id=$1",
        [action.id],
    );
    assert.equal((await account()).frozenMicros, 2 * amount);
    const current = (await overview()).actions[0];
    assert.equal(current.usedMicros, 2 * amount);
    assert.equal(current.remainingMicros, 0);
});

test("S10 只允许所有者设置可见范围的上限，旧版本、越权和重复报文不可变更限额", async (t) => {
    const { a, b, c, projectId, workspaceId } = await executionFixture(t);
    const root = "/workspaces/" + workspaceId + "/metering";
    const target = root + "/budgets";
    const intent = {
        operationId: uuid(),
        revision: 0,
        projectId,
        limitMicros: 11,
    };
    const value = receipt.parse(await a.write(target, intent));
    assert.deepEqual(await a.write(target, intent), value);
    await rejected(await b.post(target, intent), 403, "FORBIDDEN");
    assert.equal((await c.send(root + "?projectId=" + projectId)).ok, false);
    assert.equal(
        (await a.post(target, { ...intent, limitMicros: 500 })).status,
        409,
    );
    await rejected(
        await a.post(target, { ...intent, operationId: uuid() }),
        409,
        "BUDGET_STALE",
    );
    const account = accountView.parse(
        await a.read(root + "?projectId=" + projectId),
    );
    assert.equal(account.limitMicros, 11);
    assert.equal(account.revision, 1);
    assert.equal(accountView.parse(await a.read(root)).limitMicros, 0);
});

test("S10 末笔额度只有一单成功，按原操作核对响应丢失，重复结算与下载不再派发", async (t) => {
    const { db, a, b, root, account, grant, item } = await toolFixture(t);
    const tx = <R>(fn: (client: import("pg").PoolClient) => Promise<R>) =>
        transaction(db.pool, fn);
    const first = await grant(10),
        second = await grant(10);
    const race = await Promise.allSettled(
        [first, second].map((input) => tx((c) => reserveOrder(c, db, input))),
    );
    assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
    const winner = race.findIndex((r) => r.status === "fulfilled");
    const rejectedOrder = race[1 - winner];
    assert.ok(
        rejectedOrder.status === "rejected" &&
            rejectedOrder.reason.code === "BUDGET_EXHAUSTED",
    );
    const request = [first, second][winner];
    const pending = await tx((c) => reserveOrder(c, db, request));
    assert.equal(pending.state, "reserved");
    assert.equal((await account()).reservedMicros, 10);
    assert.equal((await account()).orders.length, 1);
    assert.equal(
        (
            await a.post(root + "/budgets", {
                projectId: null,
                revision: 1,
                operationId: uuid(),
                limitMicros: 9,
            })
        ).status,
        422,
    );
    const changed = {
        ...request,
        requestDigest: fingerprint({ kind: "other" }),
    };
    await assert.rejects(
        tx((c) => reserveOrder(c, db, changed)),
        { status: 409 },
    );
    await tx((c) => beginOrder(c, db, request));
    await assert.rejects(
        tx((c) => beginOrder(c, db, request)),
        { status: 409 },
    );
    await tx((c) =>
        finishOrder(c, db, pending.id, { state: "unknown", proof: "响应中断" }),
    );
    const original = await tx((c) => reserveOrder(c, db, request));
    assert.equal(original.id, pending.id);
    assert.equal(original.state, "unknown");
    assert.equal((await account()).frozenMicros, 10);
    const lookup =
        root +
        "?projectId=" +
        pending.projectId +
        "&operationId=" +
        pending.operationId;
    assert.equal(
        accountView.parse(await a.read(lookup)).orders[0].id,
        pending.id,
    );
    const proof = {
        operationId: uuid(),
        orderId: pending.id,
        revision: original.revision,
        resolution: "settled",
        actualMicros: 6,
        proof: "原平台交易流水 171，已核对",
    };
    assert.equal((await b.post(root + "/resolutions", proof)).status, 403);
    const done = await a.write(root + "/resolutions", proof);
    assert.deepEqual(await a.write(root + "/resolutions", proof), done);
    assert.equal(
        (
            await a.post(root + "/resolutions", {
                ...proof,
                operationId: uuid(),
                actualMicros: 1,
            })
        ).status,
        409,
    );
    const settled = await tx((c) =>
        finishOrder(c, db, pending.id, {
            state: "settled",
            actualMicros: 6,
            proof: "上游回执 171",
        }),
    );
    assert.equal(settled.state, "settled");
    assert.equal((await account()).remainingMicros, 4);
    assert.equal((await account()).settledMicros, 6);
    // An object retry can only look up the existing order; never create a second paid job.
    assert.equal(
        (await tx((c) => reserveOrder(c, db, request))).state,
        "settled",
    );
    await assert.rejects(
        tx((c) => beginOrder(c, db, request)),
        { status: 409 },
    );
    assert.equal((await account()).orders.length, 1);
    const overview = await a.read<{
        actions: { usedMicros: number; remainingMicros: number }[];
    }>("/items/" + item.id + "/execution");
    assert.equal(overview.actions[0].usedMicros, 6);
    assert.equal(overview.actions[0].remainingMicros, 14);
    const last = await grant(4);
    const reserved = await tx((c) => reserveOrder(c, db, last));
    await tx((c) =>
        finishOrder(c, db, reserved.id, {
            state: "released",
            proof: "未开始发送，授权已撤销",
        }),
    );
    assert.equal((await account()).remainingMicros, 4);
});

test("S10 改参数、未授权、失效授权和项目额度都在实际外发之前拒绝", async (t) => {
    const {
        db,
        a,
        b,
        root,
        projectId,
        grant,
        account,
        lease,
        runPath,
        overview,
    } = await toolFixture(t, undefined, { maxCalls: 1 });
    const request = await grant(7);
    const altered = {
        ...request,
        requestDigest: fingerprint({ text: "不同目标" }),
    };
    const reserve = (order: OrderIntent) =>
        transaction(db.pool, (c) => reserveOrder(c, db, order));
    const start = (order: OrderIntent) =>
        transaction(db.pool, (c) => beginOrder(c, db, order));
    await assert.rejects(reserve({ ...request, approvalId: null }), {
        status: 422,
    });
    await a.write(root + "/budgets", {
        projectId,
        revision: 1,
        operationId: uuid(),
        limitMicros: 6,
    });
    await assert.rejects(reserve(request), { code: "BUDGET_EXHAUSTED" });
    await a.write(root + "/budgets", {
        projectId,
        revision: 2,
        operationId: uuid(),
        limitMicros: 10,
    });
    const hold = await reserve(altered);
    await assert.rejects(start(altered));
    assert.equal((await account()).orders[0].state, "reserved");
    await transaction(db.pool, (c) =>
        finishOrder(c, db, hold.id, {
            state: "released",
            proof: "实际参数与审批不符",
        }),
    );
    const next = { ...request, operationId: uuid() };
    const pending = await reserve(next);
    await a.write(runPath(lease.runId) + "/commands", {
        revision: (await overview()).actions[0].runs[0].revision,
        type: "takeback",
        operationId: uuid(),
        reason: "改为人工核对",
    });
    await assert.rejects(start(next), { status: 409 });
    assert.equal((await account()).reservedMicros, 7);
    const path = root + "/resolutions";
    const release = {
        operationId: uuid(),
        orderId: pending.id,
        revision: pending.revision,
        resolution: "released",
        actualMicros: 0,
        proof: "接回时已确认未发出且未收费",
    };
    assert.equal((await b.post(path, release)).status, 403);
    await rejected(
        await a.post(path, { ...release, resolution: "settled" }),
        409,
        "ORDER_STALE",
    );
    await rejected(
        await a.post(path, { ...release, revision: release.revision + 1 }),
        409,
        "ORDER_STALE",
    );
    assert.equal((await a.post(path, { ...release, proof: " " })).ok, false);
    const receipt = await a.write(path, release);
    assert.deepEqual(await a.write(path, release), receipt);
    assert.equal((await account()).remainingMicros, 10);
    await a.write(runPath(lease.runId) + "/commands", {
        revision: (await overview()).actions[0].runs[0].revision,
        type: "reconcile",
        result: "stopped",
        operationId: uuid(),
        reason: "原单未发出，已确认停止",
    });
    assert.equal((await overview()).actions[0].state, "stopped");
});

test("S10 重启仅释放未出站的预留，已出站的冻结原单，更换运行不能重派", async (t) => {
    const { db, account, grant, lease, runPath, overview, a } =
        await toolFixture(t);
    const queued = await grant(4),
        sent = await grant(6);
    const one = await transaction(db.pool, (c) => reserveOrder(c, db, queued));
    const two = await transaction(db.pool, (c) => reserveOrder(c, db, sent));
    await transaction(db.pool, (c) => beginOrder(c, db, sent));
    await reconcileInterrupted(db);
    await reconcileInterrupted(db);
    const current = await account();
    assert.equal(current.orders.length, 2);
    assert.equal(
        current.orders.find((o) => o.id === one.id)?.state,
        "released",
    );
    assert.equal(current.orders.find((o) => o.id === two.id)?.state, "unknown");
    assert.equal(current.remainingMicros, 4);
    assert.equal(current.frozenMicros, 6);
    for (const intent of [sent, queued])
        await assert.rejects(
            transaction(db.pool, (c) => beginOrder(c, db, intent)),
            { code: "ORDER_STALE" },
        );
    await a.write(runPath(lease.runId) + "/commands", {
        revision: (await overview()).actions[0].runs[0].revision,
        type: "takeback",
        operationId: uuid(),
        reason: "重启后人工接回",
    });
    await assert.rejects(
        transaction(db.pool, (c) =>
            reserveOrder(c, db, { ...sent, operationId: uuid() }),
        ),
        { status: 409 },
    );
    assert.equal((await account()).orders.length, 2);
});

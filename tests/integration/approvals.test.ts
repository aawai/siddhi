import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { approvalList, type ApprovalRequest } from "../../shared/approvals.ts";
import type { ApprovalBounds } from "../../shared/metering.ts";
import {
    consumeApproval,
    requestApproval,
} from "../../src/approvals/service.ts";
import { claimAction, getReceipt } from "../../src/execution/service.ts";
import { fingerprint, sha256, transaction } from "../../src/write.ts";
import { executionFixture } from "../support/execution.ts";
import { rejected } from "../support/identity.ts";

const id = () => crypto.randomUUID();
const target = "https://example.invalid/isolated.git";
const commit = "b".repeat(40);
async function fixture(t: TestContext) {
    const prior = process.env.SIDDHI_GIT_REPOSITORIES;
    process.env.SIDDHI_GIT_REPOSITORIES = JSON.stringify([target]);
    t.after(() => {
        if (prior === undefined) delete process.env.SIDDHI_GIT_REPOSITORIES;
        else process.env.SIDDHI_GIT_REPOSITORIES = prior;
    });
    const f = await executionFixture(t, false, {
        capability: {
            permissions: ["read", "git", "submit"],
            inputs: ["document", "git"],
        },
    });
    const {
        item,
        a,
        actorId,
        db,
        plan,
        overview,
        runPath,
        available,
        as,
        node,
    } = f;
    const queued = (await overview()).actions[0].runs[0];
    await a.write(runPath(queued.id) + "/commands", {
        operationId: id(),
        type: "takeback",
        revision: queued.revision,
        reason: "改用已固定的 Git 输入",
    });
    // Synthetic immutable checkout and candidate only. No Git subprocess or network.
    const paths = { allow: ["src/"], deny: [] };
    const baseline = "a".repeat(40);
    const version = fingerprint({
        repository: target,
        ref: "main",
        baseline,
        paths,
    });
    const checkoutId = id();
    const revisionId = id();
    await db.pool.query(
        `insert into git_checkouts(id,item_id,actor_id,revision,repository,ref,baseline,paths,digest)
         values($1,$2,$3,$4,$5,'main',$6,$7,$8)`,
        [
            checkoutId,
            item.id,
            actorId,
            item.revision,
            target,
            baseline,
            paths,
            version,
        ],
    );
    await db.pool.query(
        `insert into git_revisions(id,item_id,actor_id,revision,checkout_id,baseline,commit_sha,patch,files,digest)
         values($1,$2,$3,$4,$5,$6,$7,'+fix','[{"path":"src/save.ts","status":"M"}]',$8)`,
        [
            revisionId,
            item.id,
            actorId,
            item.revision,
            checkoutId,
            baseline,
            commit,
            sha256("+fix"),
        ],
    );
    await db.pool.query(
        `insert into audit(workspace_id,actor_id,command,resource_id,details)
         values($1,$2,'git.write',$3,$4),($1,$2,'git.write',$5,$6)`,
        [
            item.workspaceId,
            actorId,
            revisionId,
            {
                kind: "revision",
                itemId: item.id,
                checkoutId,
                baseline,
                commit,
                digest: sha256("+fix"),
                revision: item.revision,
                filesDigest: fingerprint([
                    { path: "src/save.ts", status: "M" },
                ]),
            },
            checkoutId,
            {
                kind: "checkout",
                itemId: item.id,
                baseline,
                revision: item.revision,
                digest: version,
            },
        ],
    );
    await a.write(f.path + "/actions", {
        ...plan,
        paths,
        operationId: id(),
        materials: [
            ...plan.materials,
            { type: "git", id: checkoutId, digest: version },
        ],
    });
    const claim = await available();
    const { lease } = await as(node, (client, p) =>
        claimAction(client, p, claim),
    );
    const path = f.flow.path + "/approvals";
    const decisions = path + "/decisions";
    const git = { revisionId, commit, ref: "repair" };
    function request(
        action: "push" | "pull_request" = "push",
    ): ApprovalRequest {
        const parameters: ApprovalRequest["parameters"] =
            action === "push"
                ? { ...git, action }
                : { ...git, action, base: "main", title: "修复保存" };
        return {
            operationId: id(),
            parameters,
            bounds: {
                ...lease,
                action,
                target,
                version,
                params: fingerprint(parameters),
                maxMicros: 0,
                expiresAt: new Date(Date.now() + 120000).toISOString(),
            },
        };
    }
    async function approve(data = request()) {
        const { id: approvalId } = await a.write(path, data);
        const decision = {
            approvalId,
            operationId: id(),
            bounds: data.bounds,
            allow: true,
            reason: "已核对分支",
        };
        const receipt = await a.write(decisions, decision);
        assert.deepEqual(await a.write(decisions, decision), receipt);
        return decision;
    }
    function consume(
        approvalId: string,
        bounds: ApprovalBounds,
        operationId: string = id(),
    ) {
        return transaction(db.pool, (client) =>
            consumeApproval(client, approvalId, bounds, operationId),
        );
    }
    const list = async () => approvalList.parse(await a.read(path)).approvals;
    return {
        ...f,
        path,
        decisions,
        request,
        approve,
        consume,
        list,
        lease,
        claim,
    };
}

test("S08 · owner only, executor proposals, exact Git evidence, denial and operation replay", async (t) => {
    const {
        a,
        b,
        c,
        node,
        second,
        as,
        path,
        decisions,
        request,
        consume,
        list,
    } = await fixture(t);
    const data = request();
    await rejected(await c.send(path), 404, "NOT_FOUND");
    await rejected(await b.post(path, data), 403, "FORBIDDEN");
    const parameters = { ...data.parameters, commit: "c".repeat(40) };
    await rejected(
        await a.post(path, {
            ...data,
            parameters,
            bounds: { ...data.bounds, params: fingerprint(parameters) },
        }),
        409,
        "EXECUTION_STALE",
    );
    await rejected(
        await a.post(path, {
            ...data,
            bounds: { ...data.bounds, target: "other" },
        }),
        409,
        "EXECUTION_STALE",
    );
    await assert.rejects(
        as(second, (client, p) => requestApproval(client, p, data)),
        { status: 404 },
    );
    const result = await as(node, (client, p) =>
        requestApproval(client, p, data),
    );
    assert.deepEqual(
        await as(node, (client, p) => requestApproval(client, p, data)),
        result,
    );
    const [entry] = await list();
    assert.match(entry.description, /repair/);
    assert.ok(entry.description.includes(commit));
    assert.equal(entry.state, "pending");
    const decision = {
        operationId: id(),
        approvalId: result.id,
        bounds: data.bounds,
        allow: true,
        reason: "已核对",
    };
    await assert.rejects(consume(result.id, data.bounds), { status: 409 });
    await rejected(await b.post(decisions, decision), 403, "FORBIDDEN");
    await rejected(
        await a.post(decisions, decision, {
            Authorization: "Bearer " + node.token,
        }),
        403,
        "FORBIDDEN",
    );
    await rejected(
        await a.post(decisions, {
            ...decision,
            bounds: { ...data.bounds, params: fingerprint("other") },
        }),
        409,
        "EXECUTION_STALE",
    );
    await a.write(decisions, { ...decision, allow: false });
    await rejected(
        await a.post(decisions, decision),
        409,
        "IDEMPOTENCY_CONFLICT",
    );
    await rejected(
        await a.post(decisions, { ...decision, operationId: id() }),
        409,
        "EXECUTION_STALE",
    );
    await assert.rejects(consume(result.id, data.bounds), { status: 409 });
    assert.equal((await list())[0].state, "denied");
});

test("S08 · proposals share node operations, not another node's or the owner's receipts", async (t) => {
    const {
        a,
        as,
        node,
        second,
        path,
        request,
        claim,
        list,
        send,
        lease,
        runPath,
        available,
    } = await fixture(t);
    const data = request();
    const { operationId } = data;
    const propose = (input: ApprovalRequest) =>
        as(node, (client, p) => requestApproval(client, p, input));
    const conflict = { status: 409, code: "IDEMPOTENCY_CONFLICT" };
    await assert.rejects(
        propose({ ...data, operationId: claim.operationId }),
        conflict,
    );
    const [first, replay] = await Promise.all([propose(data), propose(data)]);
    assert.deepEqual(first, replay);
    assert.equal((await list()).length, 1);
    const lookup = (identity = node) =>
        as(identity, (client, p) => getReceipt(client, p, { operationId }));
    assert.deepEqual(await lookup(), first);
    await assert.rejects(lookup(second), { status: 404 });
    await assert.rejects(
        propose({ ...request("pull_request"), operationId }),
        conflict,
    );
    await assert.rejects(
        send({
            ...lease,
            eventId: operationId,
            sequence: 1,
            type: "heartbeat",
        }),
        conflict,
    );
    const owner = await a.write(path, data);
    assert.notEqual(owner.id, first.id);
    assert.deepEqual(await a.write(path, data), owner);
    const failed = await send({
        ...lease,
        eventId: id(),
        sequence: 1,
        type: "fail",
        effects: "none",
        body: "切换节点",
    });
    await a.write(runPath(lease.runId) + "/commands", {
        operationId: id(),
        type: "reassign",
        revision: failed.revision,
        nodeId: second.id,
        reason: "改由备用节点处理",
    });
    const next = await available(second);
    const replacement = await as(second, (client, p) =>
        claimAction(client, p, next),
    );
    const other = await as(second, (client, p) =>
        requestApproval(client, p, {
            ...data,
            bounds: { ...data.bounds, ...replacement.lease },
        }),
    );
    assert.notEqual(other.id, first.id);
    assert.deepEqual(await lookup(second), other);
    assert.deepEqual(await lookup(), first);
});

test("S08 · waiting blocks dispatch even after answer until the executor continues", async (t) => {
    const { a, approve, consume, lease, list, send, runPath } =
        await fixture(t);
    const { approvalId, bounds } = await approve();
    const question = await send({
        ...lease,
        eventId: id(),
        sequence: 1,
        type: "ask",
        body: "是否继续？",
    });
    const op = id();
    await assert.rejects(consume(approvalId, bounds, op), { status: 409 });
    await a.write(runPath(lease.runId) + "/commands", {
        operationId: id(),
        type: "answer",
        revision: question.revision,
        reason: "继续执行",
    });
    await assert.rejects(consume(approvalId, bounds, op), { status: 409 });
    assert.equal((await list())[0].state, "approved");
    await send({ ...lease, eventId: id(), sequence: 2, type: "continue" });
    await consume(approvalId, bounds, op);
    assert.equal((await list())[0].state, "consumed");
});

test("S08 · material edits retain readable history but invalidate open approvals", async (t) => {
    const { a, approve, consume, decisions, doc, list, path, request } =
        await fixture(t);
    const used = await approve();
    await consume(used.approvalId, used.bounds);
    const denied = request();
    const refusal = await a.write(path, denied);
    await a.write(decisions, {
        operationId: id(),
        approvalId: refusal.id,
        bounds: denied.bounds,
        allow: false,
        reason: "拒绝推送",
    });
    const approved = await approve();
    const pending = await a.write(path, request());
    await a.write("/documents/" + doc.id, {
        operationId: id(),
        base: { revision: doc.revision, digest: doc.digest },
        title: "新版规范",
        body: doc.body,
    });
    assert.deepEqual(
        Object.fromEntries((await list()).map((row) => [row.id, row.state])),
        {
            [used.approvalId]: "consumed",
            [refusal.id]: "denied",
            [approved.approvalId]: "stale",
            [pending.id]: "stale",
        },
    );
    await assert.rejects(consume(approved.approvalId, approved.bounds), {
        status: 422,
        code: "INVALID_TRANSITION",
    });
    process.env.SIDDHI_GIT_REPOSITORIES = "[]";
    assert.deepEqual(await list(), []);
});

test("S08/S10 · different bounds, push versus PR, rollback and concurrent single-use dispatch", async (t) => {
    const { approve, request, consume, list, db } = await fixture(t);
    const { approvalId, bounds } = await approve();
    const pr = await approve(request("pull_request"));
    for (const changed of [
        pr.bounds,
        { target: target + "/other" },
        { action: "pull_request" as const },
        { params: fingerprint("new branch") },
        { version: fingerprint("new version") },
        { maxMicros: 1 },
        { authGeneration: bounds.authGeneration + 1 },
        { generation: bounds.generation + 1 },
        { agreementId: id() },
        { expiresAt: new Date(Date.now() + 3600000).toISOString() },
    ])
        await assert.rejects(consume(approvalId, { ...bounds, ...changed }), {
            status: 409,
        });
    const op = id();
    await assert.rejects(
        transaction(db.pool, async (client) => {
            await consumeApproval(client, approvalId, bounds, op);
            throw new Error("intent failed");
        }),
        /intent failed/,
    );
    const attempts = await Promise.allSettled([
        consume(approvalId, bounds, op),
        consume(approvalId, bounds, op),
    ]);
    assert.equal(
        attempts.filter((outcome) => outcome.status === "fulfilled").length,
        1,
    );
    await assert.rejects(consume(approvalId, bounds), { status: 409 });
    await assert.rejects(consume(pr.approvalId, pr.bounds, op), {
        status: 409,
    });
    assert.deepEqual(
        (await list()).map((row) => row.state),
        ["approved", "consumed"],
    );
    await consume(pr.approvalId, pr.bounds);
    const audit = await db.pool.query(
        `select from audit a join outbox o on o.audit_id=a.id where a.resource_id=$1 and a.command='approval.consume'`,
        [approvalId],
    );
    assert.equal(audit.rowCount, 1);
});

test("S08/S10 · expired and withdrawn authorizations cannot be reused after re-grant", async (t) => {
    const {
        a,
        request,
        approve,
        consume,
        list,
        db,
        path,
        projectId,
        executorId,
    } = await fixture(t);
    const expired = request();
    expired.bounds.expiresAt = "2020-01-01T00:00:00Z";
    await rejected(await a.post(path, expired), 409, "EXECUTION_STALE");
    const { approvalId } = await approve();
    const [{ description }] = await list();
    const { bounds } = expired;
    await db.pool.query(
        "update execution_approvals set bounds=$2,fingerprint=$3 where id=$1",
        [approvalId, bounds, fingerprint({ bounds, description })],
    );
    await assert.rejects(consume(approvalId, bounds), { status: 409 });
    assert.equal((await list())[0].state, "expired");
    const valid = await approve();
    for (const grant of [false, true])
        await a.write(`/projects/${projectId}/access`, {
            userId: executorId,
            grant,
        });
    await assert.rejects(consume(valid.approvalId, valid.bounds), {
        status: 409,
    });
    assert.equal((await list())[0].state, "stale");
});

test("S10 · quote, grant and takeback gate a tool intent without dispatch", async (t) => {
    const limits = {
        budgetMicros: 20,
        maxCalls: 1,
        maxSeconds: 600,
        maxParallel: 1,
        retries: 0,
    };
    const { a, node, available, as, capability, flow, overview, runPath, db } =
        await executionFixture(t, false, {
            capability: {
                permissions: ["read", "tool"],
                metering: "gateway",
                limits,
            },
            plan: { limits },
        });
    const claim = await available();
    const { lease } = await as(node, (client, p) =>
        claimAction(client, p, claim),
    );
    const parameters = {
        action: "paid_tool" as const,
        quoteMicros: 10,
        parametersDigest: fingerprint({ document: "synthetic" }),
    };
    const bounds: ApprovalBounds = {
        ...lease,
        action: parameters.action,
        target: capability.key,
        version: fingerprint(capability),
        params: fingerprint(parameters),
        maxMicros: 10,
        expiresAt: new Date(Date.now() + 120000).toISOString(),
    };
    const data = { operationId: id(), parameters, bounds };
    const path = flow.path + "/approvals";
    await rejected(
        await a.post(path, { ...data, bounds: { ...bounds, maxMicros: 21 } }),
        422,
        "INVALID_TRANSITION",
    );
    await rejected(
        await a.post(path, { ...data, bounds: { ...bounds, maxMicros: 11 } }),
        409,
        "EXECUTION_STALE",
    );
    const { id: approvalId } = await a.write(path, data);
    await a.write(path + "/decisions", {
        approvalId,
        operationId: id(),
        bounds,
        allow: true,
        reason: "仅本次报价",
    });
    const run = (await overview()).actions[0].runs[0];
    await a.write(runPath(lease.runId) + "/commands", {
        operationId: id(),
        revision: run.revision,
        type: "takeback",
        reason: "接回处理",
    });
    await assert.rejects(
        transaction(db.pool, (client) =>
            consumeApproval(client, approvalId, bounds, id()),
        ),
        { status: 409 },
    );
    assert.equal(
        approvalList.parse(await a.read(path)).approvals[0].state,
        "stale",
    );
});

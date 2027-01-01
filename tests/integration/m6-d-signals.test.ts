import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { database } from "../support/database.ts";
import { openDatabase } from "../../src/database/instance.ts";
import {
    threePeople,
    rejected,
    startApi,
    account,
} from "../support/identity.ts";
import { selection } from "../support/delivery.ts";
import { startInbox } from "../../src/inbox/dispatch.ts";
import { inboxSnapshot } from "../../shared/inbox.ts";
import {
    signalSnapshot,
    channelResult,
    messageFeed,
} from "../../shared/signals.ts";

const op = () => crypto.randomUUID();
async function setup(t: import("node:test").TestContext) {
    const db = await database(t);
    const people = await threePeople(t, db);
    const { api, a, b, scope, actorId, workspaceId, projectId } = people;
    const path = "/workspaces/" + workspaceId + "/signals";
    const inbox = "/workspaces/" + workspaceId + "/inbox";
    const url = api.origin + "/api/messages/v1/feed";
    const fetchFeed = (
        token: string,
        cursor?: string,
        headers: Record<string, string> = {},
    ) =>
        fetch(url, {
            headers: {
                Authorization: "Bearer " + token,
                ...(cursor ? { "X-Message-Cursor": cursor } : {}),
                ...headers,
            },
        });
    const read = async (token: string, cursor?: string) =>
        messageFeed.parse(await b.json(await fetchFeed(token, cursor)));
    async function fence(topic: string) {
        const view = signalSnapshot.parse(await b.read(path));
        const grantTag = view.projects.find(
            (p) => p.projectId === projectId,
        )!.grantTag;
        const channelId =
            view.channels.find(
                (c) => c.topic === topic && c.projectId === projectId,
            )?.channelId ?? null;
        return { grantTag, channelId };
    }
    const issue = {
        ...(await fence("related")),
        operationId: op(),
        action: "issue",
        topic: "related",
        projectId,
        revision: 0,
        hours: 1,
    };
    const create = (title: string, project = projectId) =>
        a.write("/items", {
            ...scope,
            projectId: project,
            operationId: op(),
            title,
            question: {
                respondentId: actorId,
                body: "待定问题正文",
                blocking: true,
            },
        });
    const flush = async () => {
        const stop = startInbox(db.pool);
        try {
            const end = performance.now() + 6000;
            while (
                (
                    await db.pool.query(
                        "select from outbox where dispatched_at is null limit 1",
                    )
                ).rowCount
            ) {
                assert.ok(performance.now() < end, "投递超时");
                await sleep(30);
            }
        } finally {
            await stop();
        }
    };
    return {
        ...people,
        path,
        db,
        url,
        read,
        issue,
        fence,
        fetchFeed,
        create,
        flush,
        inbox,
    };
}

test("S03/S04/S05 跨项目只计当前可见事项，待答复→待决定→解除，不泄露独立项目", async (t) => {
    const f = await setup(t);
    const { a, b, c, path, workspaceId, projectId } = f;
    const project = await a.write("/workspaces/" + workspaceId + "/projects", {
        name: "共享项目",
        private: false,
    });
    const flow = await selection(f, "受限待决");
    await f.create("公开待决", project.id);
    const view = async () => signalSnapshot.parse(await b.read(path));
    const initial = await view();
    assert.deepEqual(
        initial.projects.filter((p) => p.count).map((p) => p.count),
        [1, 1],
    );
    assert.deepEqual(initial.counts, [{ risk: "answer", count: 2 }]);
    const hidden = signalSnapshot.parse(await c.read(path));
    assert.deepEqual(
        hidden.entries.map((row) => row.title),
        ["公开待决"],
    );
    assert.doesNotMatch(JSON.stringify(hidden), /受限待决|私有规范/);
    await rejected(
        await c.send(path + "?project=" + projectId),
        404,
        "NOT_FOUND",
    );
    await rejected(await c.post(path, f.issue), 404, "NOT_FOUND");
    await flow.send(b, {
        type: "answer",
        questionId: flow.questionId,
        body: "已确认依据",
    });
    const filtered = signalSnapshot.parse(
        await b.read(path + "?risk=decision&project=" + projectId),
    );
    assert.deepEqual(
        filtered.entries.map((row) => row.hash),
        ["question-" + flow.questionId],
    );
    await flow.send(a, flow.decision());
    assert.deepEqual(
        (await view()).entries.map((row) => row.title),
        ["公开待决"],
    );
});

test("S09/S16 明确订阅后真实客户端只接收新匹配事件，撤订与重放均不能取回凭据或延迟通知", async (t) => {
    const {
        a,
        b,
        db,
        issue,
        fence,
        projectId,
        workspaceId,
        api,
        path,
        create,
        flush,
        read,
        fetchFeed,
        inbox,
    } = await setup(t);
    await create("订阅以前");
    const subscribe = {
        ...(await fence("decision")),
        operationId: op(),
        projectId,
        topic: "decision",
        revision: 0,
        action: "subscribe",
    };
    await b.write(path, subscribe);
    const request = {
        ...issue,
        ...(await fence("decision")),
        topic: "decision",
        revision: 1,
    };
    const result = channelResult.parse(await b.write(path, request));
    const token = result.token!;
    assert.ok(token);
    const replay = channelResult.parse(await b.write(path, request));
    assert.deepEqual(replay.receipt, result.receipt);
    assert.equal(replay.token, null);
    await rejected(
        await b.post(path, { ...request, hours: 24 }),
        409,
        "IDEMPOTENCY_CONFLICT",
    );
    await rejected(
        await b.post(path, { ...request, url: "https://invalid.example" }),
        400,
        "INVALID_INPUT",
    );
    await rejected(
        await fetchFeed(token, undefined, { Cookie: "x=1" }),
        401,
        "MESSAGE_REQUIRED",
    );
    await rejected(
        await fetch(api.origin + "/api/execution/v1/actions", {
            headers: { Authorization: "Bearer " + token },
        }),
        401,
        "EXECUTOR_REQUIRED",
    );
    const saved = await db.pool.query(
        "select to_json(s) as channel,r.result,a.details from signal_channels s join receipts r on r.resource_id=s.id join audit a on a.operation_id=r.operation_id",
    );
    assert.ok(saved.rowCount);
    assert.ok(!JSON.stringify(saved.rows).includes(token));
    const now = performance.now();
    const item = await create("需确认");
    const other = await a.write("/workspaces/" + workspaceId + "/projects", {
        name: "独立范围",
        private: false,
    });
    await create("范围外", other.id);
    await a.write("/items/" + item.id + "/planning", {
        operationId: op(),
        revision: 1,
        change: { priority: 2 },
    });
    await flush();
    const delivered = await read(token);
    t.diagnostic(
        "本地可见延迟（含其他写入） " +
            Math.round(performance.now() - now) +
            " ms",
    );
    assert.deepEqual(
        delivered.entries.map((row) => row.id),
        [item.id],
    );
    assert.doesNotMatch(
        JSON.stringify(delivered),
        /待定问题正文|范围外|订阅以前/,
    );
    assert.ok(delivered.cursor);
    assert.deepEqual((await read(token, delivered.cursor)).entries, []);
    const station = inboxSnapshot.parse(await b.read(inbox));
    assert.equal(station.unread, 1);
    assert.equal(station.entries[0].id, item.id);
    await create("等待投递");
    await b.write(path, {
        ...subscribe,
        ...(await fence("decision")),
        action: "unsubscribe",
        operationId: op(),
        revision: 2,
    });
    await flush();
    await rejected(
        await fetchFeed(token, delivered.cursor),
        401,
        "MESSAGE_REQUIRED",
    );
    assert.equal(inboxSnapshot.parse(await b.read(inbox)).unread, 0);
});

test("S05/S06/S13 去关注、撤权后重新授权、撤销、过期、换代均不能补发", async (t) => {
    const {
        a,
        b,
        db,
        path,
        projectId,
        executorId,
        create,
        flush,
        read,
        fetchFeed,
        fence,
        issue,
    } = await setup(t);
    const item = await create("仅关注");
    const target = "/items/" + item.id;
    const follow = (following: boolean) =>
        b.write(target + "/follow", { operationId: op(), following });
    const update = (revision: number) =>
        a.write(target + "/planning", {
            operationId: op(),
            revision,
            change: { priority: revision === 1 ? 2 : 1 },
        });
    const open = async (revision: number) =>
        channelResult.parse(
            await b.write(path, {
                ...issue,
                ...(await fence("related")),
                operationId: op(),
                revision,
            }),
        ).token!;
    const first = await open(0);
    await follow(true);
    await update(1);
    await flush();
    const batch = await read(first);
    assert.equal(batch.entries[0].title, "仅关注");
    assert.ok(batch.cursor);
    await update(2);
    await follow(false);
    await flush();
    assert.deepEqual(await read(first, batch.cursor), {
        entries: [],
        cursor: null,
    });
    await follow(true);
    assert.deepEqual((await read(first)).entries, []);
    for (const grant of [false, true]) {
        await a.write("/projects/" + projectId + "/access", {
            userId: executorId,
            grant,
        });
        await rejected(
            await fetchFeed(first, batch.cursor),
            401,
            "MESSAGE_REQUIRED",
        );
    }
    const second = await open(0);
    await b.write(path, {
        ...(await fence("related")),
        action: "revoke",
        operationId: op(),
        revision: 1,
        projectId,
        topic: "related",
    });
    await rejected(await fetchFeed(second), 401, "MESSAGE_REQUIRED");
    const third = await open(2);
    await db.pool.query(
        "update signal_channels set issued_at=now()-interval '2 hours',expires_at=now()-interval '1 hour'",
    );
    await rejected(await fetchFeed(third), 401, "MESSAGE_REQUIRED");
    const fourth = await open(3);
    await db.pool.query("update installation set generation=generation+1");
    await rejected(await fetchFeed(fourth), 503, "NOT_READY");
    // Restart against the advanced generation: the server is ready again,
    // but the credential and its subscription still belong to the old one.
    await db.stop();
    const current = await openDatabase(db.root);
    try {
        const api = await startApi(current);
        try {
            const client = api.client();
            await client.write("/login", account("乙"));
            const restored = signalSnapshot.parse(await client.read(path));
            assert.deepEqual(restored.channels, []);
            const pull = (token: string) =>
                fetch(api.origin + "/api/messages/v1/feed", {
                    headers: { Authorization: "Bearer " + token },
                });
            await rejected(await pull(fourth), 401, "MESSAGE_REQUIRED");
            const active = channelResult.parse(
                await client.write(path, {
                    ...issue,
                    grantTag: restored.projects.find(
                        (p) => p.projectId === projectId,
                    )!.grantTag,
                    operationId: op(),
                }),
            );
            assert.deepEqual(
                messageFeed.parse(await client.json(await pull(active.token!)))
                    .entries,
                [],
            );
        } finally {
            await api.stop();
        }
    } finally {
        await current.stop();
    }
});

test("S05/S06 撤权重授后不能用旧操作创建、开通或撤销同版本的新订阅", async (t) => {
    const { path, a, b, fence, issue, projectId, executorId, fetchFeed } =
        await setup(t);
    const subscribe = async () => ({
        operationId: op(),
        action: "subscribe",
        topic: "decision",
        projectId,
        revision: 0,
        ...(await fence("decision")),
    });
    const first = await subscribe();
    await b.write(path, first);
    const delayed = {
        ...issue,
        topic: "decision",
        revision: 1,
        ...(await fence("decision")),
    };
    await b.write(path, { ...delayed, operationId: op() });
    const revoke = {
        action: "revoke",
        operationId: op(),
        projectId,
        topic: "decision",
        revision: 2,
        ...(await fence("decision")),
    };
    for (const grant of [false, true])
        await a.write("/projects/" + projectId + "/access", {
            userId: executorId,
            grant,
        });
    await rejected(await b.post(path, issue), 409, "CHANNEL_CHANGED");
    await rejected(
        await b.post(path, { ...first, operationId: op() }),
        409,
        "CHANNEL_CHANGED",
    );
    await b.write(path, await subscribe());
    await rejected(await b.post(path, delayed), 409, "CHANNEL_CHANGED");
    const fresh = await fence("decision");
    await rejected(
        await b.post(path, { ...delayed, grantTag: fresh.grantTag }),
        409,
        "CHANNEL_CHANGED",
    );
    const receipt = channelResult.parse(
        await b.write(path, { ...delayed, ...fresh, operationId: op() }),
    );
    await rejected(await b.post(path, revoke), 409, "CHANNEL_CHANGED");
    assert.deepEqual(
        messageFeed.parse(await b.json(await fetchFeed(receipt.token!)))
            .entries,
        [],
    );
});

test("S03 分解并指派只通知明确订阅的非当事人一次并定位子项", async (t) => {
    const {
        path,
        a,
        b,
        issue,
        scope,
        fence,
        actorId,
        outsiderId,
        projectId,
        flush,
        read,
        inbox,
    } = await setup(t);
    await a.write("/projects/" + projectId + "/access", {
        userId: outsiderId,
        grant: true,
    });
    const parent = await a.write("/items", {
        ...scope,
        title: "父事项",
        operationId: op(),
        question: { respondentId: actorId, body: "待拆解", blocking: true },
    });
    await b.write(path, {
        ...(await fence("handoff")),
        projectId,
        topic: "handoff",
        revision: 0,
        operationId: op(),
        action: "subscribe",
    });
    const { token } = channelResult.parse(
        await b.write(path, {
            ...issue,
            ...(await fence("handoff")),
            topic: "handoff",
            revision: 1,
        }),
    );
    await a.write("/items/" + parent.id + "/decompose", {
        operationId: op(),
        revision: 1,
        title: "分派核对",
        description: "检查合规",
        assigneeId: outsiderId,
        required: true,
    });
    await a.write("/items", { ...scope, operationId: op(), title: "未分派" });
    await flush();
    const feed = await read(token!);
    const station = inboxSnapshot.parse(await b.read(inbox));
    assert.deepEqual(
        feed.entries.map((r) => [r.title, r.label]),
        [["分派核对", "分派"]],
    );
    assert.notEqual(feed.entries[0].id, parent.id);
    assert.deepEqual(
        station.entries.map((r) => [r.id, r.label]),
        [[feed.entries[0].id, "分派"]],
    );
});

test("S05 停用账号后外部凭据立即失效", async (t) => {
    const { a, b, executorId, path, issue, fetchFeed, workspaceId } =
        await setup(t);
    const { token } = channelResult.parse(await b.write(path, issue));
    await a.write("/workspaces/" + workspaceId + "/disable", {
        userId: executorId,
    });
    await rejected(await fetchFeed(token!), 401, "MESSAGE_REQUIRED");
});

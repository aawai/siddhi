import assert from "node:assert/strict";
import { hash, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { readFile, writeFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
    connectNode,
    partialPath,
    TransferMismatch,
} from "../../scripts/private-node/client.ts";
import { chunkBytes } from "../../shared/attachments.ts";
import { privateFixture } from "../support/private-node.ts";

test("S09 私有节点指定领取、负责人答复、双向断点恢复和提交回执", async (t) => {
    const { f, root, credential } = await privateFixture(t);
    const node = await connectNode(credential);
    const { actions } = await node.poll({
        capabilities: f.grant.capabilities,
        active: [],
    });
    const { actionId, runId, generation, authGeneration } = actions.find(
        (a) => a.actionId === f.action.id,
    )!;
    const operationId = randomUUID();
    const claim = await node.claim({
        actionId,
        runId,
        generation,
        authGeneration,
        operationId,
    });
    assert.deepEqual(await node.receipt({ operationId }), claim);
    const { lease } = claim;
    const progress = await node.event({
        ...lease,
        type: "progress",
        eventId: randomUUID(),
        sequence: 1,
        progress: "已核对原文",
        blockers: "",
        next: "确认冲突策略",
    });
    const question = await node.event({
        ...lease,
        type: "ask",
        eventId: randomUUID(),
        sequence: progress.sequence + 1,
        body: "如何处理冲突？",
    });
    assert.equal(question.state, "waiting");
    const resume = {
        ...lease,
        type: "continue" as const,
        eventId: randomUUID(),
        sequence: question.sequence + 1,
    };
    await assert.rejects(node.event(resume), /HTTP 422/);
    const heartbeat = await node.renew(lease);
    assert.equal(heartbeat.state, "waiting");
    assert.equal(heartbeat.sequence, question.sequence + 1);
    const answer = {
        operationId: randomUUID(),
        type: "answer",
        revision: question.revision,
        reason: "先核对原操作，保留新编辑",
    };
    await f.a.write(f.runPath(runId) + "/commands", answer);
    const updates = await node.run({ runId, after: heartbeat.revision });
    assert.deepEqual(
        updates.events.map((e) => e.payload),
        [answer],
    );
    const cancelled = AbortSignal.abort();
    await assert.rejects(node.wait(lease, cancelled), { name: "AbortError" });
    await assert.rejects(node.renew(lease, cancelled), { name: "AbortError" });
    const state = await node.wait(lease);
    assert.equal(state.sequence, heartbeat.sequence + 1);
    assert.equal(state.answered, true);
    assert.deepEqual(
        state.events.filter((e) => e.kind === "answer").map((e) => e.payload),
        [answer],
    );
    assert.equal(
        (
            await node.event({
                ...resume,
                eventId: randomUUID(),
                sequence: state.sequence + 1,
            })
        ).state,
        "running",
    );
    const content = randomBytes(2 * chunkBytes + 123);
    const source = join(root, "源文件.bin"),
        target = join(root, "下载.bin");
    await writeFile(source, content);
    const uploadId = randomUUID();
    const stop = new AbortController();
    await assert.rejects(
        node.upload(lease, source, uploadId, {
            signal: stop.signal,
            progress: (n) => {
                if (n === chunkBytes) stop.abort();
            },
        }),
        { name: "AbortError" },
    );
    const fresh = await connectNode(credential);
    let start: number | undefined;
    const file = await fresh.upload(lease, source, uploadId, {
        progress: (n) => {
            start ??= n;
        },
    });
    assert.equal(start, chunkBytes);
    assert.deepEqual(await fresh.upload(lease, source, uploadId), file);
    const interrupt = new AbortController();
    let received = 0;
    await assert.rejects(
        fresh.download(lease, file.id, target, {
            signal: interrupt.signal,
            progress: (n) => {
                received = n;
                if (n > 0) interrupt.abort();
            },
        }),
        { name: "AbortError" },
    );
    assert.ok(received > 0 && received < content.length);
    await assert.rejects(readFile(target), { code: "ENOENT" });
    // Same length, wrong data: compare the observed bytes and keep the
    // original filename unpublished, then allow a clean resumed transfer.
    const part = partialPath(target, file.digest!);
    const corrupted = Buffer.from(content);
    corrupted[0] ^= 1;
    await writeFile(part, corrupted.subarray(0, received));
    await assert.rejects(node.download(lease, file.id, target), (error) => {
        assert.ok(error instanceof TransferMismatch);
        assert.deepEqual(error.expected, {
            digest: file.digest,
            bytes: content.length,
        });
        assert.deepEqual(error.observed, {
            digest: hash("sha256", corrupted),
            bytes: content.length,
        });
        return true;
    });
    await assert.rejects(readFile(target), { code: "ENOENT" });
    await writeFile(part, content.subarray(0, received));
    let offset: number | undefined;
    await node.download(lease, file.id, target, {
        progress: (n) => {
            offset ??= n;
        },
    });
    assert.equal(offset, received);
    assert.deepEqual(await readFile(target), content);
    const { sequence } = await node.run({ runId });
    const submit = {
        ...lease,
        ...f.flow.candidate(answer.reason),
        attachmentIds: [file.id],
        eventId: randomUUID(),
        sequence: sequence + 1,
    };
    const receipt = await node.event(submit);
    assert.equal(receipt.state, "submitted");
    assert.deepEqual(await fresh.event(submit), receipt);
    assert.deepEqual(await node.receipt({ eventId: submit.eventId }), receipt);
    assert.equal((await f.overview()).actions[0].usedMicros, 0);
});

test("S10 私有节点拒绝非回环明文，接收停止并在吊销后停止续租", async (t) => {
    const { credential, root, f } = await privateFixture(t);
    const insecure = join(root, "insecure.json");
    for (const origin of [
        "http://192.0.2.1",
        "http://127.1",
        "https://user@example.invalid",
        "https://example.invalid/path",
    ]) {
        await writeFile(
            insecure,
            JSON.stringify({ origin, token: "x".repeat(43) }),
            { mode: 0o600 },
        );
        await assert.rejects(connectNode(insecure), /HTTPS/);
    }
    const node = await connectNode(credential);
    const { lease } = await node.claim(await f.available());
    await node.cancel({ ...lease, operationId: randomUUID(), reason: "维护" });
    assert.deepEqual(
        (
            await node.poll({
                capabilities: f.grant.capabilities,
                active: [lease],
            })
        ).stop,
        [lease.runId],
    );
    await f.a.write(`${f.root}/nodes/${f.node.id}/disable`, {
        operationId: randomUUID(),
    });
    await assert.rejects(
        node.event({
            ...lease,
            type: "heartbeat",
            eventId: randomUUID(),
            sequence: 1,
        }),
        /HTTP 401/,
    );
    await assert.rejects(
        node.poll({ capabilities: f.grant.capabilities, active: [lease] }),
        /HTTP 401/,
    );
});

test("S09 最后一次进度通知不能追加或替换将发布的下载文件", async (t) => {
    const { credential, root, f } = await privateFixture(t);
    const node = await connectNode(credential);
    const { lease } = await node.claim(await f.available());
    const source = join(root, "source.bin");
    const content = randomBytes(1024);
    await writeFile(source, content);
    const file = await node.upload(lease, source, randomUUID());
    for (const operation of ["append", "replace"]) {
        const target = join(root, operation);
        const part = partialPath(target, file.digest!);
        const replacement = Buffer.alloc(content.length);
        await assert.rejects(
            node.download(lease, file.id, target, {
                progress: (bytes) => {
                    if (bytes !== content.length) return;
                    if (operation === "append") appendFileSync(part, "extra");
                    else {
                        renameSync(part, part + ".original");
                        writeFileSync(part, replacement, { mode: 0o600 });
                    }
                },
            }),
            /大小不符|发生变化/,
        );
        await assert.rejects(readFile(target), { code: "ENOENT" });
        assert.deepEqual(
            await readFile(part),
            operation === "append"
                ? Buffer.concat([content, Buffer.from("extra")])
                : replacement,
        );
    }
    const longName = join(root, "a".repeat(220));
    await node.download(lease, file.id, longName);
    assert.deepEqual(await readFile(longName), content);
    const target = join(root, "already-exists");
    await writeFile(target, "keep");
    await assert.rejects(node.download(lease, file.id, target), {
        code: "EEXIST",
    });
    assert.equal(await readFile(target, "utf8"), "keep");
});

test("S09 最后一个范围获准后租约到期，保留完整断点但不发布", async (t) => {
    const { credential, root, f } = await privateFixture(t);
    const node = await connectNode(credential);
    const { lease } = await node.claim(await f.available());
    const source = join(root, "source.bin");
    const content = randomBytes(1024);
    await writeFile(source, content);
    const file = await node.upload(lease, source, randomUUID());
    const target = join(root, "expired");
    const request = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = request;
    });
    globalThis.fetch = async (input, init) => {
        const response = await request(input, init);
        if (
            response.status === 206 &&
            response.url.endsWith("/" + file.id + "/content")
        ) {
            await f.db.pool.query(
                "update execution_runs set expires_at=clock_timestamp()-interval '1 second' where id=$1",
                [lease.runId],
            );
        }
        return response;
    };
    await assert.rejects(
        node.download(lease, file.id, target),
        /HTTP 409|租约已失效/,
    );
    await assert.rejects(readFile(target), { code: "ENOENT" });
    assert.deepEqual(
        await readFile(partialPath(target, file.digest!)),
        content,
    );
});

test("S09 等待尚未答复时只续租，不请求历史和材料", async (t) => {
    const { credential, f } = await privateFixture(t);
    const node = await connectNode(credential);
    const { lease } = await node.claim(await f.available());
    const question = await node.event({
        ...lease,
        sequence: 1,
        eventId: randomUUID(),
        type: "ask",
        body: "请确认",
    });
    const stop = new AbortController();
    const request = globalThis.fetch;
    let historyRequested = false;
    t.after(() => {
        globalThis.fetch = request;
    });
    globalThis.fetch = async (input, init) => {
        if (
            String(input)
                .split("?")[0]
                .endsWith("/runs/" + lease.runId)
        ) {
            historyRequested = true;
            stop.abort();
        }
        const response = await request(input, init);
        if (response.url.endsWith("/events"))
            setTimeout(() => stop.abort(), 100);
        return response;
    };
    await assert.rejects(node.wait(lease, stop.signal), { name: "AbortError" });
    assert.equal(historyRequested, false);
    const run = (await f.overview()).actions[0].runs[0];
    assert.equal(run.sequence, question.sequence + 1);
    assert.equal(run.state, "waiting");
});

test("S09 剩余租期少于轮询周期时仍能接收及时答复", async (t) => {
    const { credential, f } = await privateFixture(t);
    const node = await connectNode(credential);
    const { lease } = await node.claim(await f.available());
    const asked = await node.event({
        ...lease,
        type: "ask",
        eventId: randomUUID(),
        sequence: 1,
        body: "请确认",
    });
    await f.db.pool.query(
        "update execution_runs set deadline=clock_timestamp()+interval '6 seconds' where id=$1",
        [lease.runId],
    );
    const fetch = globalThis.fetch;
    let answered = false;
    t.after(() => {
        globalThis.fetch = fetch;
    });
    globalThis.fetch = async (input, init) => {
        const response = await fetch(input, init);
        if (!answered && response.url.endsWith("/events")) {
            answered = true;
            await f.a.write(f.runPath(lease.runId) + "/commands", {
                operationId: randomUUID(),
                revision: asked.revision,
                type: "answer",
                reason: "保留编辑",
            });
        }
        return response;
    };
    const result = await node.wait(lease, AbortSignal.timeout(5000));
    assert.equal(result.answered, true);
    assert.equal(
        (
            await node.event({
                ...lease,
                type: "continue",
                eventId: randomUUID(),
                sequence: result.sequence + 1,
            })
        ).state,
        "running",
    );
});

test("S09 发布前若快照被换走，保留替换文件且不发布", async (t) => {
    const { credential, root, f } = await privateFixture(t);
    const node = await connectNode(credential);
    const { lease } = await node.claim(await f.available());
    const source = join(root, "source.bin"),
        target = join(root, "download.bin");
    await writeFile(source, randomBytes(1024));
    const file = await node.upload(lease, source, randomUUID());
    const fetch = globalThis.fetch;
    let path: string | undefined;
    t.after(() => {
        globalThis.fetch = fetch;
    });
    globalThis.fetch = async (input, init) => {
        const response = await fetch(input, init);
        if (response.url.endsWith("/events") && !path) {
            const name = (await readdir(root)).find((n) =>
                /^[\da-f-]{36}$/.test(n),
            );
            if (name) {
                path = join(root, name);
                unlinkSync(path);
                writeFileSync(path, "replacement");
            }
        }
        return response;
    };
    await assert.rejects(node.download(lease, file.id, target), /发生变化/);
    assert.ok(path);
    assert.equal(await readFile(path, "utf8"), "replacement");
    await assert.rejects(readFile(target), { code: "ENOENT" });
});

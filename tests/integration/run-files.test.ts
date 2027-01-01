import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { fstatSync } from "node:fs";
import {
    open,
    readFile,
    rename,
    truncate,
    writeFile,
    type FileHandle,
} from "node:fs/promises";
import { Readable } from "node:stream";
import { chunkBytes, type AttachmentInfo } from "../../shared/attachments.ts";
import type {
    Capability,
    ClaimReceipt,
    Lease,
} from "../../shared/execution.ts";
import { partPath, objectPath } from "../../src/attachments/files.ts";
import { receive } from "../../src/attachments/store.ts";
import { fileCleanup } from "../../src/database/target.ts";
import { cancelRun } from "../../src/execution/service.ts";
import { executionFixture } from "../support/execution.ts";
import { rejected } from "../support/identity.ts";

const id = () => crypto.randomUUID();
const binary = "application/octet-stream";
function declaration() {
    return {
        operationId: id(),
        name: "核对.dat",
        mime: binary,
        bytes: 6,
        expectedDigest: createHash("sha256").update("abcdef").digest("hex"),
    };
}
async function setup(t: TestContext, overrides: Partial<Capability> = {}) {
    const fixture = await executionFixture(t, false, {
        capability: {
            inputs: ["document", "attachment"],
            outputs: ["attachment"],
            permissions: ["read", "files", "submit"],
            ...overrides,
        },
    });
    const { api, a, node, available } = fixture;
    const base = api.origin + "/api/execution/v1";
    function post(path: string, data: unknown) {
        return fetch(base + path, {
            method: "POST",
            headers: {
                Authorization: "Bearer " + node.token,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(data),
        });
    }
    async function claim() {
        const request = await available();
        const { lease } = await a.json<ClaimReceipt>(
            await post("/claim", request),
        );
        return { lease, claimId: request.operationId, files: files(lease) };
    }
    function files(lease: Lease, token = node.token) {
        const root = base + `/runs/${lease.runId}/files`;
        function request(
            path: string,
            method = "GET",
            headers: Record<string, string> = {},
            body?: string,
        ) {
            return fetch(root + path, {
                method,
                headers: {
                    Authorization: "Bearer " + token,
                    "X-Siddhi-Lease": JSON.stringify(lease),
                    ...headers,
                },
                body,
            });
        }
        return {
            request,
            start: (data: unknown) =>
                request(
                    "",
                    "POST",
                    { "Content-Type": "application/json" },
                    JSON.stringify(data),
                ),
            put: (file: string, offset: number, data: string) =>
                request(
                    `/${file}?offset=${offset}`,
                    "PUT",
                    { "Content-Type": binary },
                    data,
                ),
            complete: (file: string) => request(`/${file}/complete`, "POST"),
            cancel: (file: string) => request(`/${file}`, "DELETE"),
            get: (file: string) => request(`/${file}`),
            content: (file: string, range?: string) =>
                request(
                    `/${file}/content`,
                    "GET",
                    range ? { Range: range } : {},
                ),
        };
    }
    return { ...fixture, claim, post, asFiles: files, ...(await claim()) };
}

test("S09 无效执行凭据优先于租约、声明、路径、分片和传输上限错误", async (t) => {
    const { files, lease, asFiles } = await setup(t);
    const unknown = asFiles(lease, "z".repeat(43));
    const file = id();
    const oversized = "a".repeat(chunkBytes + 1);
    for (const response of [
        await unknown.request("/" + file, "GET", { "X-Siddhi-Lease": "" }),
        await unknown.start({}),
        await unknown.cancel("bad"),
        await unknown.put(file, -1, "data"),
        await unknown.put(file, 0, ""),
        await unknown.put(file, 0, oversized),
    ])
        await rejected(response, 401, "EXECUTOR_REQUIRED");
    await rejected(await files.put(file, 0, oversized), 413, "TOO_LARGE");
    await rejected(await files.put(file, 0, ""), 400, "INVALID_INPUT");
});

// Hold back EOF on just this inode so the test can act during a real full-file
// pass, without relying on a particular disk speed or a multi-GiB fixture.
async function duringVerification(
    t: TestContext,
    path: string,
    complete: () => Promise<Response>,
    action: () => Promise<void>,
) {
    const file = await open(path);
    const { dev, ino } = await file.stat();
    const prototype: FileHandle = Object.getPrototypeOf(file);
    await file.close();
    const create = prototype.createReadStream;
    let entered!: () => void;
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => {
        entered = resolve;
    });
    const released = new Promise<void>((resolve) => {
        resume = resolve;
    });
    const hook = t.mock.method(
        prototype,
        "createReadStream",
        function (this: FileHandle, ...args: Parameters<typeof create>) {
            const stream = create.apply(this, args);
            const stat = fstatSync(this.fd);
            if (dev !== stat.dev || ino !== stat.ino) return stream;
            return Readable.from(
                (async function* () {
                    yield* stream;
                    entered();
                    await released;
                })(),
            );
        },
    );
    const response = complete();
    const signal = AbortSignal.timeout(10000);
    const timeout = new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
        }),
    );
    try {
        assert.equal(
            await Promise.race([paused, response, timeout]),
            undefined,
            "verification did not pause",
        );
        await Promise.race([action(), timeout]);
    } finally {
        hook.mock.restore();
        resume();
    }
    return response;
}

test("S09 校验期间心跳可续约，发布前重查分片版本和取消状态", async (t) => {
    const { db, files, a, lease, send } = await setup(t);
    async function upload() {
        const file = await a.json<AttachmentInfo>(
            await files.start(declaration()),
        );
        await a.json(await files.put(file.id, 0, "abcdef"));
        return file.id;
    }
    const first = await upload();
    const path = await partPath(db.root, db.generation, first);
    const changed = await duringVerification(
        t,
        path,
        () => files.complete(first),
        async () => {
            await send({
                ...lease,
                type: "heartbeat",
                sequence: 1,
                eventId: id(),
            });
            await writeFile(path + ".new", "broken", { mode: 0o600 });
            await rename(path + ".new", path);
        },
    );
    await rejected(changed, 422, "INVALID_TRANSITION");
    await rejected(await files.content(first), 404, "NOT_FOUND");
    await a.json(await files.cancel(first));
    const second = await upload();
    const published = await a.json<AttachmentInfo>(
        await files.complete(second),
    );
    assert.equal(published.digest, declaration().expectedDigest);
    const duplicate = await upload();
    const cancelled = await duringVerification(
        t,
        await objectPath(db.root, published.digest!),
        () => files.complete(duplicate),
        async () => {
            await send({
                ...lease,
                type: "heartbeat",
                sequence: 2,
                eventId: id(),
            });
            await a.json(await files.cancel(duplicate));
        },
    );
    await rejected(cancelled, 404, "NOT_FOUND");
    assert.equal(await (await files.content(second)).text(), "abcdef");
});

test("S09 取消回滚保留断点，提交后清理校验中的分片且不影响其它代次", async (t) => {
    const { db, a, files, lease, as, node } = await setup(t);
    const file = await a.json<AttachmentInfo>(await files.start(declaration()));
    const path = await partPath(db.root, db.generation, file.id);
    const other = await partPath(db.root, db.generation + 1, file.id);
    await writeFile(other, "other", { mode: 0o600 });
    await a.json(await files.put(file.id, 0, "abc"));
    const abandoned = await a.json<AttachmentInfo>(
        await files.start(declaration()),
    );
    const tail = await partPath(db.root, db.generation, abandoned.id);
    const input = { ...lease, operationId: id(), reason: "取消上传" };
    await assert.rejects(
        as(node, async (client, principal) => {
            // A failed first chunk leaves bytes even though received rolls back to zero.
            await receive(
                db,
                client,
                {
                    actorId: principal.actorId,
                    itemId: lease.itemId,
                    runId: lease.runId,
                },
                abandoned.id,
                0,
                Buffer.from("abc"),
            );
            await cancelRun(client, principal, input);
            assert.equal(await readFile(path, "utf8"), "abc");
            throw new Error("rollback");
        }),
        /rollback/,
    );
    assert.equal(await readFile(tail, "utf8"), "abc");
    await a.json(await files.put(file.id, 3, "def"));
    const response = await duringVerification(
        t,
        path,
        () => files.complete(file.id),
        async () => {
            const queue = fileCleanup.get(db.pool)!;
            let release!: () => void;
            queue.pending = new Promise<void>((resolve) => {
                release = resolve;
            });
            try {
                await as(node, (client, principal) =>
                    cancelRun(client, principal, input),
                );
                assert.equal(await readFile(path, "utf8"), "abcdef");
                await rejected(
                    await files.get(file.id),
                    409,
                    "EXECUTION_STALE",
                );
            } finally {
                release();
            }
            await queue.pending;
            await assert.rejects(readFile(path), { code: "ENOENT" });
            await assert.rejects(readFile(tail), { code: "ENOENT" });
            assert.equal(await readFile(other, "utf8"), "other");
        },
    );
    await rejected(response, 409, "EXECUTION_STALE");
});

test("S09 对象截断后全量与范围下载均返回完整 JSON 错误", async (t) => {
    const { db, a, files } = await setup(t);
    const file = await a.json<AttachmentInfo>(await files.start(declaration()));
    await a.json(await files.put(file.id, 0, "abcdef"));
    const published = await a.json<AttachmentInfo>(
        await files.complete(file.id),
    );
    await truncate(await objectPath(db.root, published.digest!), 3);
    for (const range of [undefined, "bytes=0-1"]) {
        const response = await files.content(file.id, range);
        assert.equal(response.headers.get("content-range"), null);
        assert.equal(response.headers.get("content-disposition"), null);
        const length = response.headers.get("content-length");
        if (length !== null)
            assert.equal(
                Number(length),
                (await response.clone().arrayBuffer()).byteLength,
            );
        await rejected(response, 503, "INVALID_OBJECT");
    }
});

test("S09 运行附件按节点幂等，断点并发、摘要、范围读取和提交均绑定本次尝试", async (t) => {
    const {
        a,
        files,
        lease,
        claimId,
        second,
        asFiles,
        flow,
        post,
        plan,
        path,
        claim,
    } = await setup(t);
    const data = declaration();
    const host = { ...data, itemId: lease.itemId };
    await rejected(await files.start(host), 400, "INVALID_INPUT");
    await rejected(
        await files.start({ ...data, documentId: id() }),
        400,
        "INVALID_INPUT",
    );
    await rejected(
        await files.start({ ...data, operationId: claimId }),
        409,
        "IDEMPOTENCY_CONFLICT",
    );
    // The issuer already used this operation for an identical browser upload.
    const browser = await a.write<AttachmentInfo>("/attachments", host);
    const [first, repeat] = await Promise.all([
        files.start(data),
        files.start(data),
    ]);
    const pending = await a.json<AttachmentInfo>(first);
    assert.deepEqual(await a.json(repeat), pending);
    const file = pending.id;
    assert.notEqual(file, browser.id);
    assert.equal(pending.itemId, lease.itemId);
    await rejected(
        await files.start({ ...data, name: "改名" }),
        409,
        "IDEMPOTENCY_CONFLICT",
    );
    await rejected(await files.get(browser.id), 404, "NOT_FOUND");
    await rejected(await files.put(browser.id, 0, "abc"), 404, "NOT_FOUND");
    await rejected(
        await a.post(`/attachments/${file}/cancel`),
        404,
        "NOT_FOUND",
    );
    await rejected(
        await asFiles(lease, second.token).get(file),
        404,
        "NOT_FOUND",
    );
    await rejected(
        await files.request("/" + file, "GET", { "X-Siddhi-Lease": "{}" }),
        400,
        "INVALID_INPUT",
    );
    await rejected(
        await files.request("/" + file, "GET", {
            "X-Siddhi-Lease": JSON.stringify({ ...lease, runId: id() }),
        }),
        404,
        "NOT_FOUND",
    );
    await rejected(
        await asFiles({
            ...lease,
            authGeneration: lease.authGeneration + 1,
        }).put(file, 0, "abc"),
        409,
        "EXECUTION_STALE",
    );
    await rejected(await files.put(file, 1, "abc"), 409, "OFFSET_CONFLICT");
    for (const response of await Promise.all([
        files.put(file, 0, "abc"),
        files.put(file, 0, "abc"),
    ]))
        assert.deepEqual(await a.json(response), { received: 3 });
    await rejected(await files.put(file, 0, "abd"), 409, "OFFSET_CONFLICT");
    assert.equal(
        (await a.json<AttachmentInfo>(await files.get(file))).received,
        3,
    );
    await rejected(await files.complete(file), 422, "INVALID_TRANSITION");
    await rejected(await files.content(file), 404, "NOT_FOUND");
    const submit = {
        ...lease,
        ...flow.candidate("核对结果"),
        sequence: 1,
        eventId: id(),
        attachmentIds: [file],
    };
    await rejected(await post("/events", submit), 404, "NOT_FOUND");
    assert.deepEqual(await a.json(await files.put(file, 3, "def")), {
        received: 6,
    });
    const result = await a.json<AttachmentInfo>(await files.complete(file));
    assert.equal(result.digest, data.expectedDigest);
    assert.deepEqual(await a.json(await files.complete(file)), result);
    const part = await files.content(file, "bytes=1-3");
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-range"), "bytes 1-3/6");
    assert.equal(await part.text(), "bcd");
    assert.equal((await files.content(file, "bytes=6-")).status, 416);
    assert.equal(await (await files.content(file)).text(), "abcdef");
    const other = await a.json<AttachmentInfo>(
        await files.start(declaration()),
    );
    await a.json(await files.put(other.id, 0, "abcdef"));
    await a.json(await files.complete(other.id));
    assert.equal(
        (await a.json<{ state: string }>(await post("/events", submit))).state,
        "submitted",
    );
    await rejected(await files.content(file), 409, "EXECUTION_STALE");
    await rejected(await files.start(data), 409, "EXECUTION_STALE");

    // Same actor, item and object digest: only the explicitly frozen ID travels.
    await a.write(path + "/actions", {
        ...plan,
        operationId: id(),
        materials: [{ type: "attachment", id: file, digest: result.digest }],
    });
    const next = await claim();
    assert.deepEqual(await a.json(await next.files.get(file)), result);
    assert.equal(
        await (await next.files.content(file, "bytes=-2")).text(),
        "ef",
    );
    await rejected(await next.files.content(other.id), 404, "NOT_FOUND");
    await rejected(await next.files.complete(file), 404, "NOT_FOUND");
    await rejected(await next.files.cancel(other.id), 404, "NOT_FOUND");
    await rejected(await next.files.start(data), 409, "IDEMPOTENCY_CONFLICT");
    await rejected(
        await post("/events", { ...submit, ...next.lease, eventId: id() }),
        404,
        "NOT_FOUND",
    );
});

test("S09 运行与普通上传共享空间预留；摘要失败可取消，停用凭据后不准续写或取回", async (t) => {
    const { db, a, files, lease, root, node, workspaceId } = await setup(t);
    await a.write(`/workspaces/${workspaceId}/storage`, { quota: 6 });
    const data = declaration();
    const { id: file } = await a.json<AttachmentInfo>(await files.start(data));
    await rejected(
        await a.post("/attachments", {
            ...declaration(),
            itemId: lease.itemId,
        }),
        422,
        "QUOTA_EXCEEDED",
    );
    await a.json(await files.put(file, 0, "broken"));
    await rejected(await files.complete(file), 422, "DIGEST_MISMATCH");
    await rejected(await files.content(file), 404, "NOT_FOUND");
    assert.deepEqual(await a.json(await files.cancel(file)), { ok: true });
    await rejected(await files.get(file), 404, "NOT_FOUND");
    const pending = await a.json<AttachmentInfo>(
        await files.start(declaration()),
    );
    await a.json(await files.put(pending.id, 0, "abc"));
    await a.write(root + "/nodes/" + node.id + "/disable", {
        operationId: id(),
    });
    await fileCleanup.get(db.pool)!.pending;
    await assert.rejects(
        readFile(await partPath(db.root, db.generation, pending.id)),
        { code: "ENOENT" },
    );
    for (const response of await Promise.all([
        files.put(pending.id, 3, "def"),
        files.cancel(pending.id),
        files.get(pending.id),
        files.complete(pending.id),
        files.content(pending.id),
        files.start(declaration()),
    ]))
        await rejected(response, 401, "EXECUTOR_REQUIRED");
    const browser = await a.write<AttachmentInfo>("/attachments", {
        ...declaration(),
        itemId: lease.itemId,
    });
    assert.equal(browser.bytes, 6);
    assert.equal(browser.received, 0);
});

test("S09 材料改版后原声明不再提供文件访问", async (t) => {
    const { a, files, doc } = await setup(t);
    const data = declaration();
    const { id: file } = await a.json<AttachmentInfo>(await files.start(data));
    await a.write("/documents/" + doc.id, {
        operationId: id(),
        base: { revision: doc.revision, digest: doc.digest },
        title: "规范改版",
        body: doc.body,
    });
    await rejected(await files.start(data), 409, "EXECUTION_STALE");
    await rejected(await files.put(file, 0, "abc"), 409, "EXECUTION_STALE");
});

for (const restriction of [
    { permissions: ["read", "submit"] },
    { outputs: ["text"] },
] satisfies Partial<Capability>[]) {
    test(`S09 能力未授予${restriction.outputs ? "附件输出" : "文件权限"}时不能预留`, async (t) => {
        const { files } = await setup(t, restriction);
        await rejected(await files.start(declaration()), 404, "NOT_FOUND");
    });
}

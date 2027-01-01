import { createHash, randomUUID } from "node:crypto";
import {
    constants,
    linkSync,
    lstatSync,
    unlinkSync,
    type BigIntStats,
} from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
    attachmentInfo,
    chunkBytes,
    maxFileBytes,
} from "../../shared/attachments.ts";
import {
    claim,
    lease,
    nodePoll,
    restrictedTools,
    runEvent,
    type AvailableAction,
    type ClaimReceipt,
    type EventReceipt,
    type Lease,
    type RunHistory,
    type RunView,
} from "../../shared/execution.ts";
import { id } from "../../shared/identity.ts";
import { runFileStart } from "../../shared/run-files.ts";

const credentials = z.strictObject({
    origin: z.string(),
    token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
const binary = "application/octet-stream";
const heartbeatMs = 20_000;
// Two 16 GiB verification passes at 128 MiB/s take 256 s. Leave room
// for publication while staying below fetch's 300 s headers timeout.
const completionMs = 280_000;
export class NodeError extends Error {}
export class NodeRejection extends NodeError {}

type Content = { digest: string | null; bytes: number };
// A failed integrity check must expose the observed value to the caller,
// without putting paths, endpoints or credentials in the CLI error message.
export class TransferMismatch extends NodeError {
    readonly expected: Content;
    readonly observed: Content;
    constructor(message: string, expected: Content, observed: Content) {
        super(message);
        this.expected = expected;
        this.observed = observed;
    }
}
export type TransferOptions = {
    signal?: AbortSignal;
    // Confirmed bytes, including the starting offset on a resumed transfer.
    progress?: (bytes: number) => void;
};

async function connection(path: string) {
    const file = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
        const stat = await file.stat();
        if (
            !stat.isFile() ||
            stat.size > 4096 ||
            stat.mode & 0o077 ||
            stat.uid !== process.getuid?.()
        )
            throw new NodeError("请使用当前用户独占的凭据文件（权限 0600）");
        const content = await file.readFile("utf8");
        let parsed: unknown;
        try {
            parsed = JSON.parse(content);
        } catch {
            throw new NodeError("节点凭据格式无效");
        }
        const data = credentials.safeParse(parsed);
        if (!data.success) throw new NodeError("节点凭据格式无效");
        const { origin, token } = data.data;
        const url = URL.parse(origin);
        if (
            !url ||
            url.origin !== origin ||
            !(
                url.protocol === "https:" ||
                (url.protocol === "http:" &&
                    ["127.0.0.1", "[::1]"].includes(url.hostname))
            )
        )
            throw new NodeError("仅允许规范的 HTTPS 来源或本机回环 HTTP 来源");
        return { origin, token };
    } finally {
        await file.close();
    }
}

async function digest(
    file: FileHandle,
    bytes: number,
    buffer: Buffer,
    signal: AbortSignal,
) {
    const sha = createHash("sha256");
    for (let pos = 0; pos < bytes;) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(
            buffer,
            0,
            Math.min(buffer.length, bytes - pos),
            pos,
        );
        if (!bytesRead) throw new NodeError("文件在传输期间被截断");
        const chunk = buffer.subarray(0, bytesRead);
        sha.update(chunk);
        pos += bytesRead;
    }
    return sha.digest("hex");
}

function checkVersion(path: string, expected: BigIntStats) {
    const current = lstatSync(path, { bigint: true });
    if (
        current.dev !== expected.dev ||
        current.ino !== expected.ino ||
        current.size !== expected.size ||
        current.ctimeNs !== expected.ctimeNs ||
        current.mtimeNs !== expected.mtimeNs ||
        current.nlink !== 1n
    )
        throw new NodeError("下载文件在校验期间发生变化");
}

function unlinkOwned(path: string, owned: BigIntStats) {
    const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (file && file.dev === owned.dev && file.ino === owned.ino)
        unlinkSync(path);
}

// Fixed-size names leave room for a legal 255-byte destination component.
export function partialPath(target: string, digest: string) {
    const key = createHash("sha256")
        .update(basename(target))
        .update("\0")
        .update(digest)
        .digest("hex");
    return join(dirname(target), ".siddhi-" + key + ".part");
}

// The endpoint and its secret are provisioned together; jobs never select an origin.
export async function connectNode(path: string) {
    const { origin, token } = await connection(path);
    async function request(
        route: string,
        init: RequestInit = {},
        signal?: AbortSignal,
        timeoutMs = 45_000,
    ) {
        const headers = new Headers(init.headers);
        headers.set("Authorization", "Bearer " + token);
        const timeout = AbortSignal.timeout(timeoutMs);
        const response = await fetch(origin + "/api/execution/v1" + route, {
            ...init,
            headers,
            credentials: "omit",
            redirect: "error",
            signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        });
        if (!response.ok) {
            await response.body?.cancel();
            const message = `节点请求失败（HTTP ${response.status}）${response.status === 401 ? "，凭据已失效，请停止执行" : ""}`;
            if ([400, 401, 403, 404, 409, 413, 422].includes(response.status))
                throw new NodeRejection(message);
            throw new NodeError(message);
        }
        return response;
    }
    async function json<T>(
        route: string,
        body?: unknown,
        signal?: AbortSignal,
    ): Promise<T> {
        const response = await request(
            route,
            body === undefined
                ? {}
                : {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify(body),
                  },
            signal,
        );
        const value = await response.json();
        signal?.throwIfAborted();
        return value as T;
    }
    const poll = (data: z.input<typeof nodePoll>, signal?: AbortSignal) =>
        json<{ actions: AvailableAction[]; stop: string[] }>(
            "/poll",
            nodePoll.parse(data),
            signal,
        );
    const event = (data: z.input<typeof runEvent>, signal?: AbortSignal) =>
        json<EventReceipt>("/events", runEvent.parse(data), signal);
    const run = (
        data: z.input<typeof restrictedTools.get_run>,
        signal?: AbortSignal,
    ) => {
        const { runId, after } = restrictedTools.get_run.parse(data);
        return json<
            RunHistory & {
                decisionIds: string[];
                plan: ClaimReceipt["plan"] | null;
                materials: unknown[];
            }
        >(
            `/runs/${runId}` + (after === undefined ? "" : `?after=${after}`),
            undefined,
            signal,
        );
    };
    const status = (runId: string, signal?: AbortSignal) =>
        json<RunView>(
            "/runs/" + id.parse(runId) + "/status",
            undefined,
            signal,
        );
    async function heartbeat(active: Lease, signal?: AbortSignal) {
        signal?.throwIfAborted();
        const state = await status(active.runId, signal);
        if (
            !["claimed", "running", "waiting"].includes(state.state) ||
            state.generation !== active.generation ||
            state.authGeneration !== active.authGeneration
        )
            throw new NodeError("租约已失效，请停止执行");
        signal?.throwIfAborted();
        const receipt = await event(
            {
                ...active,
                eventId: randomUUID(),
                sequence: state.sequence + 1,
                type: "heartbeat",
            },
            signal,
        );
        return { receipt, answered: state.answered };
    }
    async function renew(input: Lease, signal?: AbortSignal) {
        return (await heartbeat(lease.parse(input), signal)).receipt;
    }
    async function wait(input: Lease, signal?: AbortSignal) {
        const { result, receipt } = await withHeartbeat(
            input,
            signal,
            "wait",
            (active, signal) => run({ runId: active.runId }, signal),
        );
        if (result.state !== "waiting" || !result.answered)
            throw new NodeError("等待已结束，请核对执行状态");
        // Heartbeats can finish after the history snapshot was taken.
        if (result.sequence < receipt.sequence) {
            result.sequence = receipt.sequence;
            result.revision = receipt.revision;
            result.expiresAt = receipt.expiresAt;
        }
        return result;
    }
    // Own the sender sequence through hashing, remote verification and history reads.
    // Drain the last heartbeat before the caller can send its next event.
    async function withHeartbeat<T>(
        input: Lease,
        external: AbortSignal | undefined,
        mode: "wait" | "transfer" | "work",
        work: (active: Lease, signal: AbortSignal) => Promise<T>,
    ) {
        const active = lease.parse(input);
        const stop = new AbortController();
        const signal = external
            ? AbortSignal.any([stop.signal, external])
            : stop.signal;
        async function beat() {
            const next = await heartbeat(active, signal);
            if (mode === "wait" && next.receipt.state !== "waiting")
                throw new NodeError("当前执行未在等待答复");
            if (mode === "transfer" && next.receipt.state === "waiting")
                throw new NodeError("等待负责人答复期间不能传输文件");
            if (
                mode === "work" &&
                (next.receipt.isolated !== false ||
                    !["claimed", "running"].includes(next.receipt.state))
            )
                throw new NodeError("租约已失效，请停止执行");
            return next;
        }
        let latest = await beat();
        function nextBeat() {
            const expiry = latest.receipt.expiresAt;
            if (!expiry) throw new NodeError("租约已失效，请停止执行");
            const left = Date.parse(expiry) - Date.now();
            if (!(left > 0)) throw new NodeError("租约已失效，请停止执行");
            return Math.min(heartbeatMs, Math.max(50, Math.floor(left / 3)));
        }
        while (mode === "wait" && !latest.answered) {
            await delay(nextBeat(), undefined, { signal });
            latest = await beat();
        }
        let timer: NodeJS.Timeout | undefined;
        let pending: Promise<void> | undefined;
        let done = false;
        let expiryTimer: NodeJS.Timeout | undefined;
        function schedule() {
            // A renewal request may outlive the last confirmed lease. Stop
            // local subprocesses even if the server has not responded yet.
            if (mode === "work") {
                clearTimeout(expiryTimer);
                expiryTimer = setTimeout(
                    () => stop.abort(new NodeError("租约已到期，请停止执行")),
                    Date.parse(latest.receipt.expiresAt!) - Date.now(),
                );
            }
            timer = setTimeout(() => {
                pending = beat()
                    .then((next) => {
                        latest = next;
                        if (!done) schedule();
                    })
                    .catch((error) => stop.abort(error));
            }, nextBeat());
        }
        signal.throwIfAborted();
        schedule();
        let result: T;
        try {
            result = await work(active, signal);
        } finally {
            done = true;
            clearTimeout(timer);
            await pending;
            clearTimeout(expiryTimer);
        }
        signal.throwIfAborted();
        return { result, receipt: latest.receipt };
    }
    async function transfer<T>(
        input: Lease,
        options: TransferOptions,
        work: (
            root: string,
            headers: Record<string, string>,
            signal: AbortSignal,
        ) => Promise<T>,
    ) {
        const { result } = await withHeartbeat(
            input,
            options.signal,
            "transfer",
            (active, signal) =>
                work(
                    `/runs/${active.runId}/files`,
                    { "X-Siddhi-Lease": JSON.stringify(active) },
                    signal,
                ),
        );
        return result;
    }
    async function upload(
        active: Lease,
        source: string,
        operationId: string,
        options: TransferOptions & {
            mime?: string;
            onReserve?: () => void;
        } = {},
    ) {
        return transfer(active, options, async (root, headers, signal) => {
            const file = await open(
                source,
                constants.O_RDONLY |
                    constants.O_NOFOLLOW |
                    constants.O_NONBLOCK,
            );
            try {
                const stat = await file.stat();
                const bytes = stat.size;
                if (!stat.isFile() || bytes < 1 || bytes > maxFileBytes)
                    throw new NodeError("请选择非空且不超过 16 GiB 的普通文件");
                const buffer = Buffer.allocUnsafe(Math.min(bytes, chunkBytes));
                const expectedDigest = await digest(
                    file,
                    bytes,
                    buffer,
                    signal,
                );
                const start = runFileStart.parse({
                    operationId,
                    name: basename(source),
                    mime: options.mime ?? binary,
                    bytes,
                    expectedDigest,
                });
                signal.throwIfAborted();
                options.onReserve?.();
                const response = await request(
                    root,
                    {
                        method: "POST",
                        headers: {
                            ...headers,
                            "Content-Type": "application/json",
                        },
                        body: JSON.stringify(start),
                    },
                    signal,
                );
                const pending = attachmentInfo.parse(await response.json());
                const route = root + "/" + pending.id;
                let offset = pending.received;
                options.progress?.(offset);
                while (offset < bytes) {
                    signal.throwIfAborted();
                    const { bytesRead } = await file.read(
                        buffer,
                        0,
                        Math.min(bytes - offset, buffer.length),
                        offset,
                    );
                    if (!bytesRead) throw new NodeError("文件已截断");
                    const part = await request(
                        `${route}?offset=${offset}`,
                        {
                            method: "PUT",
                            headers: { ...headers, "Content-Type": binary },
                            body: buffer.subarray(0, bytesRead),
                        },
                        signal,
                    );
                    offset += bytesRead;
                    if (
                        ((await part.json()) as { received: number })
                            .received !== offset
                    )
                        throw new NodeError(
                            "分片回执位置不符，请以原操作编号重试",
                        );
                    options.progress?.(offset);
                }
                signal.throwIfAborted();
                const result = pending.digest
                    ? pending
                    : attachmentInfo.parse(
                          await (
                              await request(
                                  route + "/complete",
                                  { method: "POST", headers },
                                  signal,
                                  completionMs,
                              )
                          ).json(),
                      );
                if (result.digest !== expectedDigest || result.bytes !== bytes)
                    throw new TransferMismatch(
                        "上传摘要或大小不符",
                        { digest: expectedDigest, bytes },
                        { digest: result.digest, bytes: result.bytes },
                    );
                return result;
            } finally {
                await file.close();
            }
        });
    }
    async function download(
        active: Lease,
        fileId: string,
        target: string,
        options: TransferOptions & {
            checkInfo?: (info: z.infer<typeof attachmentInfo>) => void;
        } = {},
    ) {
        // A resumed file can still have other writers. Publish a private inode
        // containing exactly the chunks hashed, never a hard link to .part.
        const staged = join(dirname(target), randomUUID());
        // Pin both inodes until the pathname checks and cleanup are complete.
        // Otherwise unlink + recreate could recycle an inode during renewal.
        let partial: FileHandle | undefined, stagedFile: FileHandle | undefined;
        let created: BigIntStats | undefined;
        try {
            const { info, temp, version, verified } = await transfer(
                active,
                options,
                async (root, headers, signal) => {
                    const route = root + "/" + id.parse(fileId);
                    const info = attachmentInfo.parse(
                        await (
                            await request(route, { headers }, signal)
                        ).json(),
                    );
                    if (!info.digest || info.id !== fileId)
                        throw new NodeError("附件尚未完成或编号不符");
                    options.checkInfo?.(info);
                    const temp = partialPath(target, info.digest);
                    const file = await open(
                        temp,
                        constants.O_CREAT |
                            constants.O_RDWR |
                            constants.O_NOFOLLOW |
                            constants.O_NONBLOCK,
                        0o600,
                    );
                    partial = file;
                    const stat = await file.stat();
                    if (
                        !stat.isFile() ||
                        stat.nlink !== 1 ||
                        stat.mode & 0o077 ||
                        stat.uid !== process.getuid?.() ||
                        stat.size > info.bytes
                    )
                        throw new NodeError("断点文件不安全或大小不符");
                    let pos = stat.size;
                    options.progress?.(pos);
                    while (pos < info.bytes) {
                        signal.throwIfAborted();
                        const end =
                            Math.min(pos + 8 * chunkBytes, info.bytes) - 1;
                        const response = await request(
                            route + "/content",
                            {
                                headers: {
                                    ...headers,
                                    Range: `bytes=${pos}-${end}`,
                                },
                            },
                            signal,
                        );
                        if (
                            !response.body ||
                            response.status !== 206 ||
                            response.headers.get("content-range") !==
                                `bytes ${pos}-${end}/${info.bytes}`
                        ) {
                            await response.body?.cancel();
                            throw new NodeError("下载范围不符");
                        }
                        for await (const chunk of response.body) {
                            if (pos + chunk.length > end + 1)
                                throw new NodeError("下载超出范围");
                            let offset = 0;
                            while (offset < chunk.length) {
                                const { bytesWritten } = await file.write(
                                    chunk,
                                    offset,
                                    chunk.length - offset,
                                    pos,
                                );
                                if (!bytesWritten)
                                    throw new NodeError("无法写入下载文件");
                                pos += bytesWritten;
                                offset += bytesWritten;
                            }
                            options.progress?.(pos);
                            signal?.throwIfAborted();
                        }
                        if (pos !== end + 1)
                            throw new NodeError("下载不完整，请重试");
                    }
                    const version = await file.stat({ bigint: true });
                    if (version.size !== BigInt(info.bytes))
                        throw new NodeError("断点文件大小不符");
                    checkVersion(temp, version);
                    const snapshot = await open(staged, "wx+", 0o600);
                    stagedFile = snapshot;
                    created = await snapshot.stat({ bigint: true });
                    // Copy by descriptor, not a replaceable pathname. Verify the
                    // inode that will actually be published, under a stable version.
                    const buffer = Buffer.allocUnsafe(
                        Math.min(info.bytes, chunkBytes),
                    );
                    for (let pos = 0; pos < info.bytes;) {
                        signal.throwIfAborted();
                        const { bytesRead } = await file.read(
                            buffer,
                            0,
                            Math.min(buffer.length, info.bytes - pos),
                            pos,
                        );
                        if (!bytesRead) throw new NodeError("断点文件大小不符");
                        await snapshot.writeFile(buffer.subarray(0, bytesRead));
                        pos += bytesRead;
                    }
                    await snapshot.sync();
                    const verified = await snapshot.stat({
                        bigint: true,
                    });
                    const expected = { digest: info.digest, bytes: info.bytes };
                    if (verified.size !== version.size)
                        throw new TransferMismatch(
                            "下载文件大小不符",
                            expected,
                            { digest: null, bytes: Number(verified.size) },
                        );
                    const actual = await digest(
                        snapshot,
                        info.bytes,
                        buffer,
                        signal,
                    );
                    if (actual !== info.digest)
                        throw new TransferMismatch(
                            "下载摘要不符，请移走断点文件后重试",
                            expected,
                            { digest: actual, bytes: info.bytes },
                        );
                    checkVersion(staged, verified);
                    return { temp, info, version, verified };
                },
            );
            // Serialize the final authorization with the drained background heartbeat.
            const receipt = await renew(active, options.signal);
            checkVersion(temp, version);
            checkVersion(staged, verified);
            options.signal?.throwIfAborted();
            if (
                receipt.state === "waiting" ||
                !receipt.expiresAt ||
                !(Date.parse(receipt.expiresAt) > Date.now())
            )
                throw new NodeError("租约已失效，请停止执行");
            linkSync(staged, target);
            unlinkOwned(temp, version);
            return info;
        } finally {
            try {
                if (created) unlinkOwned(staged, created);
            } finally {
                await Promise.all([partial?.close(), stagedFile?.close()]);
            }
        }
    }
    return {
        poll,
        renew,
        wait,
        work: <T>(
            active: Lease,
            task: (signal: AbortSignal) => Promise<T>,
            signal?: AbortSignal,
        ) => withHeartbeat(active, signal, "work", (_, live) => task(live)),
        run,
        event,
        upload,
        download,
        claim: (data: z.input<typeof claim>, signal?: AbortSignal) =>
            json<ClaimReceipt>("/claim", claim.parse(data), signal),
        status,
        cancel: (
            data: z.input<typeof restrictedTools.cancel_run>,
            signal?: AbortSignal,
        ) =>
            json<unknown>(
                "/cancel",
                restrictedTools.cancel_run.parse(data),
                signal,
            ),
        receipt: (data: z.input<typeof restrictedTools.get_receipt>) => {
            const ref = restrictedTools.get_receipt.parse(data);
            return json<unknown>(
                "/receipts/" +
                    ("eventId" in ref
                        ? "events/" + ref.eventId
                        : "operations/" + ref.operationId),
            );
        },
    };
}

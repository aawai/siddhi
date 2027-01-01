import assert from "node:assert/strict";
import type { DocumentDetail } from "../../shared/documents.ts";
import type { Session } from "../../shared/identity.ts";
import type { InboxSnapshot } from "../../shared/inbox.ts";
import type { ItemDetail, Receipt } from "../../shared/items.ts";
import type { QueuePage } from "../../shared/planning.ts";
import type { SearchResponse } from "../../shared/search.ts";
import { fingerprint } from "../../src/write.ts";
import {
    actors,
    docs,
    document,
    expected,
    key,
    member,
    targets,
    words,
    workspace,
} from "./dataset.ts";

export const limits = {
    list: 300,
    detail: 300,
    single: 500,
    double: 500,
    mixed: 500,
    save: 500,
    notify: 2000,
};
export type Metric = keyof typeof limits;
export const timeoutMs = 15000;
const space = "/workspaces/" + workspace;
const inbox = space + "/inbox";
const rosters = actors.map(expected);

async function check(response: Response) {
    if (!response.ok) {
        const body = (await response.json()) as { error?: { code: string } };
        throw new Error(`HTTP ${response.status} ${body.error?.code}`);
    }
}

type SessionHeaders = {
    Cookie: string;
    "X-Expected-User-Id": string;
    "X-Expected-Epoch": string;
};
export async function login(
    origin: string,
    password: string,
    epoch: string,
    stop: AbortSignal,
) {
    const sessions: SessionHeaders[] = [];
    for (const i of actors) {
        const signal = AbortSignal.any([stop, AbortSignal.timeout(timeoutMs)]);
        const response = await fetch(origin + "/api/v1/login", {
            method: "POST",
            headers: { Origin: origin, "Content-Type": "application/json" },
            body: JSON.stringify({ handle: "s19-" + i, password }),
            signal,
        });
        await check(response);
        await response.arrayBuffer();
        const Cookie = response.headers.get("set-cookie")?.split(";")[0];
        assert(Cookie);
        const headers = {
            Cookie,
            "X-Expected-User-Id": member(i),
            "X-Expected-Epoch": epoch,
        };
        const current = await fetch(origin + "/api/v1/session", {
            headers,
            signal,
        });
        await check(current);
        const who = (await current.json()) as Session;
        assert.equal(who.user?.id, member(i));
        assert.equal(who.epoch, epoch);
        assert.equal(
            who.workspaces.find((row) => row.id === workspace)?.members.length,
            50,
        );
        sessions.push(headers);
    }
    assert.equal(new Set(sessions.map((x) => x.Cookie)).size, 10);
    return sessions;
}

export type Sample = {
    actor: number;
    iteration: number;
    ms: number;
    firstRequestMs?: number;
    ok: boolean;
    error?: string;
    revision?: number;
    seq?: string;
    target?: string;
};
export function sampler(
    metric: Metric,
    origin: string,
    sessions: SessionHeaders[],
    stop: AbortSignal,
) {
    const heads =
        metric === "save"
            ? actors.map((i) => ({
                  revision: 1,
                  digest: fingerprint(document(i, 1)),
              }))
            : [];
    const serial = actors.map(() => 0);
    const base = origin + "/api/v1";
    return async function measure(actor: number, iteration: number) {
        stop.throwIfAborted();
        const sample: Sample = { actor, iteration, ms: 0, ok: false };
        const ordinal = 10 * serial[actor]++ + actor;
        const signal = AbortSignal.any([stop, AbortSignal.timeout(timeoutMs)]);
        const headers = sessions[actor];
        const roster = rosters[actor];
        let start = performance.now();
        let end: number | undefined;
        async function request<T>(path: string, data?: unknown, timed = true) {
            const init: RequestInit = data
                ? {
                      method: "POST",
                      headers: {
                          ...headers,
                          Origin: origin,
                          "Content-Type": "application/json",
                      },
                      body: JSON.stringify(data),
                      signal,
                  }
                : { headers, signal };
            if (timed) start = performance.now();
            const response = await fetch(base + path, init);
            await check(response);
            const raw = await response.text();
            if (timed) end = performance.now();
            return JSON.parse(raw) as T;
        }
        try {
            switch (metric) {
                case "list": {
                    const page = await request<QueuePage>(space + "/queue");
                    assert(
                        page.hasMore && page.items.length === 50,
                        "wrong queue size",
                    );
                    for (const [n, row] of page.items.entries()) {
                        const want = roster.list[n];
                        assert(
                            row.id === want.id &&
                                row.workspaceId === workspace &&
                                row.status === "pending" &&
                                row.kind === "standard" &&
                                row.title === want.title &&
                                row.private === want.private &&
                                row.ownerId === want.ownerId &&
                                row.projectId === want.projectId &&
                                row.revision === 1,
                            "wrong or unauthorized queue entry " + n,
                        );
                    }
                    break;
                }
                case "detail": {
                    const want = roster.detail;
                    const row = await request<ItemDetail>("/items/" + want.id);
                    assert(
                        row.id === want.id &&
                            row.workspaceId === workspace &&
                            row.ownerId === want.ownerId &&
                            !row.private &&
                            !row.projectId &&
                            row.title === want.title &&
                            row.description === want.description &&
                            row.revision === 1 &&
                            row.status === "pending" &&
                            row.kind === "standard",
                        "wrong item detail",
                    );
                    break;
                }
                case "single":
                case "double":
                case "mixed": {
                    const word = words[metric];
                    const page = await request<SearchResponse>(
                        space + "/search?q=" + encodeURIComponent(word),
                    );
                    const expected = roster[metric];
                    assert.equal(
                        page.count,
                        expected.count,
                        "wrong visible result count",
                    );
                    assert.equal(page.hits.length, expected.hits.length);
                    for (const [n, hit] of page.hits.entries()) {
                        const want = expected.hits[n];
                        assert(
                            hit.id === want.id &&
                                hit.title === want.title &&
                                hit.revision === 1 &&
                                hit.excerpt.includes(word),
                            "wrong or unauthorized hit " + n,
                        );
                        if ("blockId" in want) {
                            assert(
                                hit.kind === "document" &&
                                    hit.blockId === want.blockId &&
                                    hit.start === hit.excerpt.indexOf(word) &&
                                    hit.end === hit.start + word.length,
                                "wrong block location",
                            );
                        } else
                            assert(
                                hit.kind === "item" && hit.blockId === null,
                                "wrong item match",
                            );
                    }
                    break;
                }
                case "save": {
                    const { id } = docs[actor];
                    const revision = heads[actor].revision + 1;
                    const data = document(actor, revision);
                    const operationId = key(100000 + ordinal);
                    const path = "/documents/" + id;
                    const receipt = await request<Receipt>(path, {
                        ...data,
                        operationId,
                        base: heads[actor],
                    });
                    assert.deepEqual(receipt, { id, operationId, revision });
                    // The save receipt has no digest. Verify the persisted head
                    // separately; this GET is not part of the API latency.
                    const saved = await request<DocumentDetail>(
                        path,
                        undefined,
                        false,
                    );
                    const digest = fingerprint(data);
                    assert(
                        saved.id === id &&
                            saved.revision === revision &&
                            saved.authorId === member(actor) &&
                            saved.digest === digest &&
                            fingerprint({
                                title: saved.title,
                                body: saved.body,
                            }) === digest,
                        "wrong saved revision or digest",
                    );
                    heads[actor] = { revision, digest };
                    sample.revision = revision;
                    break;
                }
                case "notify": {
                    const receiver = (actor + 1) % 10;
                    const recipient = sessions[receiver];
                    const target = targets[ordinal];
                    sample.target = target.id;
                    const operationId = key(200000 + ordinal);
                    const cancel = new AbortController();
                    const online = AbortSignal.any([signal, cancel.signal]);
                    try {
                        let committed = false;
                        while (true) {
                            const requested = performance.now();
                            const snapshot = await fetch(base + inbox, {
                                headers: recipient,
                                signal: online,
                            });
                            await check(snapshot);
                            const raw = await snapshot.text();
                            sample.firstRequestMs ??=
                                performance.now() - requested;
                            const state = JSON.parse(raw) as InboxSnapshot;
                            const { cursor, epoch, stamp } = state;
                            assert.equal(epoch, recipient["X-Expected-Epoch"]);
                            const entry = state.entries.find(
                                (e) => e.id === target.id,
                            );
                            if (entry) {
                                end = performance.now();
                                assert(
                                    committed &&
                                        entry.kind === "item" &&
                                        entry.title === target.title &&
                                        entry.unread &&
                                        entry.label === "提到我" &&
                                        entry.hash?.startsWith("comment-") &&
                                        entry.seq &&
                                        BigInt(entry.seq) <= BigInt(cursor),
                                    "incorrect mention",
                                );
                                sample.seq = entry.seq;
                                break;
                            }
                            const stream = await fetch(
                                base +
                                    inbox +
                                    "/events?" +
                                    new URLSearchParams({
                                        cursor,
                                        epoch,
                                        stamp,
                                    }),
                                { headers: recipient, signal: online },
                            );
                            await check(stream);
                            assert(
                                stream.headers
                                    .get("content-type")
                                    ?.startsWith("text/event-stream"),
                            );
                            // Headers are sent with the ready comment after the
                            // authenticated first poll. Do not submit beforehand.
                            if (!committed) {
                                const receipt = await request<Receipt>(
                                    "/items/" + target.id + "/comments",
                                    {
                                        operationId,
                                        revision: 1,
                                        body: "联验提醒 " + ordinal,
                                        mentions: [member(receiver)],
                                    },
                                    false,
                                );
                                start = performance.now();
                                assert.deepEqual(receipt, {
                                    id: target.id,
                                    operationId,
                                    revision: 2,
                                });
                                committed = true;
                            }
                            const frame = await stream.text();
                            const payload = frame.match(
                                /^event: invalidate\ndata: (.+)$/m,
                            );
                            assert(
                                frame.startsWith(": ready\n\n") && payload,
                                "SSE closed without invalidation",
                            );
                            const event = JSON.parse(payload[1]);
                            assert(
                                event.epoch === epoch &&
                                    BigInt(event.cursor) >= BigInt(cursor),
                                "invalid cursor or epoch",
                            );
                        }
                    } finally {
                        cancel.abort();
                    }
                    break;
                }
            }
            sample.ok = true;
        } catch (error) {
            stop.throwIfAborted();
            // Do not record response bodies or assertion diffs.
            sample.error = signal.aborted
                ? "timeout"
                : error instanceof assert.AssertionError
                  ? "incorrect result"
                  : error instanceof Error && /^HTTP \d{3} /.test(error.message)
                    ? error.message.slice(0, 8)
                    : "operation failed";
        }
        sample.ms = (end ?? performance.now()) - start;
        return sample;
    };
}

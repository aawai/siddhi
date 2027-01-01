import { deepEqual } from "@tanstack/react-router";
import { z } from "zod";
import {
    baseDocument,
    block,
    body,
    digest,
    type DocumentDetail,
} from "../../../shared/documents.ts";
import { id } from "../../../shared/identity.ts";
import type { ApiClient } from "../api.ts";
import { uuid } from "../uuid.ts";
import { openDraft } from "./draft-crypto.ts";

// A paste may exceed the server block limit. Keep the structure and unique
// IDs checked so the author can reopen and trim before submitting.
const localBody = body.safeExtend({ content: z.array(block).min(1) });

// The operation is a receipt locator only. Never infer an exact retry payload
// from an editor value (even when it appears not to have changed).
const entry = z.strictObject({
    scope: z.string(),
    writer: id,
    stamp: id,
    time: z.int(),
    base: baseDocument.nullable(),
    requiresEdit: z.boolean().optional(),
    draft: z.strictObject({
        title: z.string(),
        private: z.boolean(),
        body: localBody,
    }),
    pending: z.strictObject({ operationId: id, later: z.boolean() }).optional(),
});
export type Entry = z.infer<typeof entry>;
export type Draft = Entry["draft"];
export type Scope = {
    epoch: string;
    userId: string;
    workspaceId: string;
    projectId: string | null;
    documentId?: string;
};
export function namespace(scope: Scope) {
    return JSON.stringify([
        scope.epoch,
        scope.userId,
        scope.workspaceId,
        scope.projectId,
        scope.documentId ?? null,
    ]);
}
export function basis(doc?: DocumentDetail) {
    return doc ? { revision: doc.revision, digest: doc.digest } : null;
}
// A text match is not enough: selections depend on block IDs, and edits
// to marks, links or attachments can leave the displayed text unchanged.
export function matchesHead(draft: Draft, head: DocumentDetail) {
    return (
        draft.title === head.title &&
        draft.private === head.private &&
        deepEqual(draft.body, head.body)
    );
}
export function rebase(draft: Draft, head: DocumentDetail): Draft {
    const live = new Set(head.body.content.map((b) => b.attrs.blockId));
    return {
        title: draft.title,
        private: head.private,
        body: {
            type: "doc",
            content: draft.body.content.map((b) =>
                live.has(b.attrs.blockId)
                    ? b
                    : { ...b, attrs: { ...b.attrs, blockId: uuid() } },
            ),
        },
    };
}
export async function authorize(
    api: ApiClient,
    scope: Scope,
    signal: AbortSignal,
) {
    const { workspaceId, projectId, documentId } = scope;
    const path = `/workspaces/${workspaceId}/draft-key?project=${projectId ?? "workspace"}&document=${documentId ?? "new"}`;
    const { key } = await api.get(
        path,
        z.strictObject({ key: digest }),
        AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    );
    signal.throwIfAborted();
    return key;
}

export type Row = Pick<Entry, "scope" | "writer" | "stamp"> & {
    cipher: string;
};
export function saveMarker(scope: Scope) {
    return "siddhi.save:" + namespace(scope);
}
export async function decode(row: Row, key: string) {
    const value = entry.parse(JSON.parse(await openDraft(key, row.cipher)));
    if (
        value.scope !== row.scope ||
        value.writer !== row.writer ||
        value.stamp !== row.stamp
    )
        throw new Error("草稿来源不匹配");
    return value;
}
export type Vault = { scope: Scope; key: string };
export function branch(
    vault: Vault,
    writer: string,
    draft: Draft,
    base: Entry["base"],
    pending?: Entry["pending"],
): Entry {
    return {
        scope: namespace(vault.scope),
        writer,
        stamp: uuid(),
        time: Date.now(),
        base,
        pending,
        draft: { title: draft.title, private: draft.private, body: draft.body },
    };
}

// Check liveness without sharing content. BroadcastChannel works on LAN HTTP
// where navigator.locks is unavailable. Stamp checks remain authoritative.
const channelName = "siddhi:editing";
export function announce(writer: string) {
    const channel = new BroadcastChannel(channelName);
    channel.onmessage = ({ data }) => {
        if (data?.query) channel.postMessage({ queryId: data.query, writer });
    };
    return () => channel.close();
}
export async function inactive(rows: Row[]) {
    if (!rows.length) return rows;
    const channel = new BroadcastChannel(channelName);
    const query = uuid();
    const live = new Set<string>();
    channel.onmessage = ({ data }) => {
        if (data?.queryId === query) live.add(data.writer);
    };
    channel.postMessage({ query });
    await new Promise<void>((done) => setTimeout(done, 100));
    channel.close();
    return rows.filter((row) => !live.has(row.writer));
}

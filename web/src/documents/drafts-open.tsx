import { useEffect, useState, type ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import { id } from "../../../shared/identity.ts";
import {
    documentDetail,
    type DocumentDetail,
} from "../../../shared/documents.ts";
import { ApiError, message, type ApiClient } from "../api.ts";
import { useLogin } from "../identity/session.tsx";
import { NotFound } from "../identity/workspace.tsx";
import { records, replace } from "./draft-store.ts";
import { checkSave } from "../operations.ts";
import type { Place } from "../resource.tsx";
import { Notice } from "../ui.tsx";
import {
    authorize,
    branch,
    decode,
    inactive,
    matchesHead,
    namespace,
    saveMarker,
    type Entry,
    type Scope,
    type Vault,
} from "./drafts.ts";

export type Recovery = {
    vault: Vault;
    entries: Entry[];
    damaged: Pick<Entry, "scope" | "writer" | "stamp">[];
    marker?: string;
    warning?: string;
    unavailable?: boolean;
    head?: DocumentDetail;
};
export const lostSnapshot =
    "上次未保存，无法重发原请求。请核对草稿，重新编辑并明确保存。";
export function clearMarker(marker: string, operationId: string) {
    try {
        if (sessionStorage.getItem(marker) === operationId)
            sessionStorage.removeItem(marker);
    } catch {
        /* The encrypted branch is independent of tab storage. */
    }
}
function markerValue(marker: string) {
    try {
        return sessionStorage.getItem(marker);
    } catch {
        return null;
    }
}
function check(
    api: ApiClient,
    scope: Scope,
    operationId: string,
    signal: AbortSignal,
) {
    return checkSave(
        api,
        scope.workspaceId,
        {
            command: scope.documentId ? "document.save" : "document.create",
            target: scope.documentId ?? scope.projectId,
            operationId,
            snapshot: null,
        },
        signal,
    );
}
async function recover(
    api: ApiClient,
    scope: Scope,
    signal: AbortSignal,
    initial?: DocumentDetail,
    marker?: string,
) {
    const prior = marker && markerValue(marker);
    if (prior && !id.safeParse(prior).success)
        return {
            error: "无法读取上次保存的核对编号，请检查标签页存储。未发送任何文档内容。",
        };
    const vault = { scope, key: await authorize(api, scope, signal) };
    const recovery: Recovery = { vault, entries: [], damaged: [], marker };
    const rows = await records(namespace(scope)).catch(() => {
        recovery.unavailable = true;
        return [];
    });
    const available = await inactive(rows);
    const items: Entry[] = [];
    for (const row of available) {
        try {
            items.push(await decode(row, vault.key));
        } catch {
            const { scope, writer, stamp } = row;
            recovery.damaged.push({ scope, writer, stamp });
        }
    }
    items.sort((a, b) => b.time - a.time);
    const operations = new Set<string>();
    if (prior) operations.add(prior);
    for (const item of items) {
        if (item.pending) operations.add(item.pending.operationId);
        else if (
            !item.requiresEdit &&
            initial &&
            item.base?.revision === initial.revision &&
            item.base.digest === initial.digest &&
            matchesHead(item.draft, initial)
        ) {
            // A previous tab may have closed after undoing back to this exact head.
            await replace(item);
        } else recovery.entries.push(item);
    }
    for (const operationId of operations) {
        const item = items.find((e) => e.pending?.operationId === operationId);
        const result = await check(api, scope, operationId, signal);
        if (result.state === "unknown")
            return { error: "上次保存结果未知。请继续核对，不要重新创建。" };
        if (result.state === "absent") {
            if (item) {
                const next = {
                    ...branch(vault, item.writer, item.draft, item.base),
                    requiresEdit: !item.pending?.later,
                };
                await replace(item, next, vault.key);
                recovery.entries.push(next);
            }
            recovery.warning = lostSnapshot;
            if (marker) clearMarker(marker, operationId);
            continue;
        }
        const { id: documentId, revision } = result.receipt;
        const head = await api.get(
            "/documents/" + documentId,
            documentDetail,
            AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        );
        signal.throwIfAborted();
        if (
            item?.pending?.later &&
            (head.revision !== revision || !matchesHead(item.draft, head))
        ) {
            const destination = { ...scope, documentId };
            const key = scope.documentId
                ? vault.key
                : await authorize(api, destination, signal);
            const version = head.versions.find((v) => v.revision === revision);
            const next = branch(
                { scope: destination, key },
                item.writer,
                item.draft,
                version ? { revision, digest: version.digest } : item.base,
            );
            await replace(item, next, key);
            if (scope.documentId) recovery.entries.push(next);
        } else if (item) await replace(item);
        if (!scope.documentId) return { documentId, operationId };
        if (marker) clearMarker(marker, operationId);
        recovery.head = head;
    }
    return { recovery };
}
export function OpenDrafts({
    place,
    initial,
    children,
}: {
    place: Place;
    initial?: DocumentDetail;
    children: (value: Recovery) => ReactNode;
}) {
    const { session, api } = useLogin();
    const navigate = useNavigate();
    const epoch = session.epoch,
        userId = session.user.id,
        workspaceId = place.workspace.id,
        projectId = place.project?.id ?? null,
        documentId = initial?.id;
    const [recovery, setRecovery] = useState<Recovery>();
    const [attempt, retry] = useState(0);
    const [error, setError] = useState("");
    const [denied, setDenied] = useState(false);
    useEffect(() => {
        const controller = new AbortController();
        const marker = documentId
            ? saveMarker({ epoch, userId, workspaceId, projectId, documentId })
            : [
                  "siddhi.create",
                  epoch,
                  userId,
                  workspaceId,
                  projectId ?? "workspace",
              ].join(":");
        void recover(
            api,
            { epoch, userId, workspaceId, projectId, documentId },
            controller.signal,
            initial,
            marker,
        )
            .then(async (result) => {
                if (controller.signal.aborted) return;
                if (result.documentId) {
                    await navigate({
                        to: "/documents/$id",
                        params: { id: result.documentId },
                        replace: true,
                    });
                    if (marker) clearMarker(marker, result.operationId);
                } else if (result.error) setError(result.error);
                else setRecovery(result.recovery);
            })
            .catch((reason) => {
                if (controller.signal.aborted) return;
                if (
                    reason instanceof ApiError &&
                    [401, 403, 404].includes(reason.status)
                )
                    setDenied(true);
                else setError(message(reason));
            });
        return () => controller.abort();
    }, [
        api,
        epoch,
        userId,
        workspaceId,
        projectId,
        documentId,
        initial,
        navigate,
        attempt,
    ]);
    if (denied) return <NotFound title="文档不可用" />;
    if (error)
        return (
            <div className="stack">
                <Notice>{error}</Notice>
                <button
                    type="button"
                    onClick={() => {
                        setError("");
                        retry((n) => n + 1);
                    }}
                >
                    继续核对
                </button>
            </div>
        );
    if (!recovery) return <p role="status">正在核对本机草稿…</p>;
    return children(recovery);
}

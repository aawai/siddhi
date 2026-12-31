import { useEffect, useRef, useState } from "react";
import { useBlocker, useNavigate } from "@tanstack/react-router";
import {
    documentDetail,
    type Body,
    type CreateDocument,
    type SaveDocument,
    type DocumentDetail,
} from "../../../shared/documents.ts";
import { receipt, type Receipt } from "../../../shared/items.ts";
import { ApiError, message } from "../api.ts";
import { useLogin } from "../identity/session.tsx";
import { checkSave } from "../operations.ts";
import type { Place } from "../resource.tsx";
import { uuid } from "../uuid.ts";

export type Draft = { title: string; body: Body; private: boolean };
function emptyDraft(): Draft {
    return {
        title: "",
        private: false,
        body: {
            type: "doc",
            content: [{ type: "paragraph", attrs: { blockId: uuid() } }],
        },
    };
}
type Attempt = { operationId: string; edits: number } & (
    | {
          command: "document.create";
          target: string | null;
          snapshot: CreateDocument;
      }
    | { command: "document.save"; target: string; snapshot: SaveDocument }
);
type Phase =
    | "idle"
    | "saving"
    | "checking"
    | "source"
    | "unknown"
    | "retry"
    | "stale";
function freeze(
    { workspace, project }: Place,
    base: DocumentDetail | undefined,
    draft: Draft,
    edits: number,
): Attempt {
    const operationId = uuid();
    const { title, body } = draft;
    // ProseMirror produces a fresh immutable JSON tree for each change. Keep
    // that value, not the live editor, even when the title changes mid-flight.
    if (base)
        return {
            command: "document.save",
            target: base.id,
            operationId,
            edits,
            snapshot: {
                operationId,
                title,
                body,
                base: { revision: base.revision, digest: base.digest },
            },
        };
    const target = project?.id ?? null;
    return {
        command: "document.create",
        target,
        operationId,
        edits,
        snapshot: {
            operationId,
            workspaceId: workspace.id,
            projectId: target,
            private: draft.private,
            title,
            body,
        },
    };
}
export function clearMarker(marker: string, operationId: string) {
    if (sessionStorage.getItem(marker) === operationId)
        sessionStorage.removeItem(marker);
}
export function useDocumentSession(
    place: Place,
    initial?: DocumentDetail,
    marker?: string,
) {
    const { api, refresh } = useLogin();
    const navigate = useNavigate();
    const [base, setBase] = useState(initial);
    const [draft, setDraft] = useState<Draft>(() => initial ?? emptyDraft());
    const [dirty, setDirty] = useState(false);
    const [editorKey, setEditorKey] = useState(0);
    const [phase, setPhase] = useState<Phase>("idle");
    const [error, setError] = useState("");
    const [revoked, setRevoked] = useState(false);
    const [conflict, setConflict] = useState<DocumentDetail>();
    const pending = useRef<Attempt | null>(null);
    const created = useRef<string | null>(null);
    const token = useRef<string | null>(null);
    const edits = useRef(0);
    const flight = useRef<AbortController | null>(null);
    const source = useRef<{ resume?: () => void } | null>(null);
    const sourceGeneration = useRef(0);
    function sourceOpen(open: boolean) {
        if (open) {
            sourceGeneration.current++;
            source.current ??= {};
        } else {
            source.current?.resume?.();
            source.current = null;
        }
    }
    async function loadDocument(id: string) {
        try {
            return await api.get("/documents/" + id, documentDetail);
        } catch (error) {
            if (error instanceof ApiError && error.status === 404)
                setRevoked(true);
            throw error;
        }
    }
    async function checkAccess(reason: unknown): Promise<never> {
        // A missing respondent or item does not revoke document access.
        if (base && reason instanceof ApiError && reason.status === 404) {
            await loadDocument(base.id);
            // The document is still readable. Refresh choices before allowing
            // the author to resubmit to a member who may have lost access.
            await refresh();
        }
        throw reason;
    }
    useEffect(
        () => () => {
            flight.current?.abort();
            source.current?.resume?.();
        },
        [],
    );
    useBlocker({
        disabled: !dirty || revoked,
        shouldBlockFn: () => {
            if (!window.confirm("尚有未保存的编辑，确定放弃并离开？"))
                return true;
            // An explicit in-app departure ends this draft. A browser reload
            // instead keeps the marker so /write resolves to the saved document.
            if (marker && created.current) clearMarker(marker, created.current);
            return false;
        },
        enableBeforeUnload: dirty && !revoked,
    });
    function edit(change: Partial<Draft>) {
        edits.current++;
        setDraft((value) => ({ ...value, ...change }));
        setDirty(true);
    }
    function reset(value: Draft, changed: boolean) {
        setDraft(value);
        setDirty(changed);
        setEditorKey((n) => n + 1);
    }
    async function openCreated(id: string) {
        await navigate({
            to: "/documents/$id",
            params: { id },
            replace: true,
            ignoreBlocker: true,
        });
        if (marker && created.current) clearMarker(marker, created.current);
    }
    function resolve(remote: DocumentDetail, keepDraft: boolean) {
        setBase(remote);
        setConflict(undefined);
        setError("");
        if (!keepDraft) {
            reset(remote, false);
            if (!initial) void openCreated(remote.id);
            return;
        }
        // Retired block IDs cannot be resurrected as an old anchor.
        const live = new Set(remote.body.content.map((b) => b.attrs.blockId));
        const content = draft.body.content.map((b) =>
            live.has(b.attrs.blockId)
                ? b
                : { ...b, attrs: { ...b.attrs, blockId: uuid() } },
        );
        reset({ ...draft, body: { type: "doc", content } }, true);
    }
    function finish(attempt: Attempt) {
        if (marker && attempt.command === "document.create" && !created.current)
            clearMarker(marker, attempt.operationId);
        pending.current = null;
        token.current = null;
        setPhase("idle");
    }
    async function readLatest(id: string, signal: AbortSignal) {
        setPhase("checking");
        let remote: DocumentDetail;
        let generation: number;
        do {
            while (source.current) {
                setPhase("source");
                const dialog = source.current;
                await new Promise<void>((resume) => {
                    dialog.resume = resume;
                });
                signal.throwIfAborted();
                setPhase("checking");
            }
            // Even a dialog opened and cancelled entirely during the GET
            // invalidates its result. Only repeat the authorized read.
            generation = sourceGeneration.current;
            remote = await api.get(
                "/documents/" + id,
                documentDetail,
                AbortSignal.any([signal, AbortSignal.timeout(15000)]),
            );
            signal.throwIfAborted();
        } while (generation !== sourceGeneration.current);
        return remote;
    }
    async function readConflict(id: string, signal: AbortSignal) {
        try {
            const remote = await readLatest(id, signal);
            setConflict(remote);
            setPhase("idle");
        } catch (reason) {
            if (!signal.aborted) setPhase("stale");
            throw reason;
        }
    }
    async function committed(
        attempt: Attempt,
        saved: Receipt,
        signal: AbortSignal,
    ) {
        const remote = await readLatest(saved.id, signal);
        // Until we leave /write, a reload must recover this exact create,
        // even while a later revision save is in flight.
        if (attempt.command === "document.create")
            created.current = attempt.operationId;
        finish(attempt);
        setBase(remote);
        if (edits.current !== attempt.edits) {
            if (remote.revision !== saved.revision) setConflict(remote);
            return;
        }
        if (remote.revision !== saved.revision) reset(remote, false);
        else {
            setDraft(remote);
            setDirty(false);
        }
        if (!initial) await openCreated(saved.id);
    }
    async function reconcile(attempt: Attempt, signal: AbortSignal) {
        setPhase("checking");
        const result = await checkSave(
            api,
            place.workspace.id,
            attempt,
            signal,
        );
        switch (result.state) {
            case "committed":
                return committed(attempt, result.receipt, signal);
            case "absent":
                if (result.retryToken) {
                    token.current = result.retryToken;
                    setPhase("retry");
                    return;
                }
                finish(attempt);
                setError(
                    "上次未保存，无法重发原请求。请核对当前内容后重新编辑并保存。",
                );
                return;
            case "unknown":
                setPhase("unknown");
        }
    }
    async function send(attempt: Attempt, signal: AbortSignal) {
        const creating = attempt.command === "document.create";
        const path = creating ? "/documents" : "/documents/" + attempt.target;
        const permit = token.current;
        token.current = null;
        setPhase("saving");
        let saved: Receipt;
        try {
            saved = await api.post(
                path,
                attempt.snapshot,
                receipt,
                permit ? { "X-Document-Retry": permit } : undefined,
            );
        } catch (reason) {
            signal.throwIfAborted();
            if (
                reason instanceof ApiError &&
                reason.status < 500 &&
                reason.code !== "WRITE_FENCED"
            ) {
                if (
                    reason.status === 401 ||
                    reason.status === 403 ||
                    reason.status === 404 ||
                    reason.code === "IDEMPOTENCY_CONFLICT"
                )
                    throw reason;
                finish(attempt);
                if (!creating && reason.code === "DOCUMENT_STALE")
                    return readConflict(attempt.target, signal);
                setError(message(reason));
                return;
            }
            return reconcile(attempt, signal);
        }
        signal.throwIfAborted();
        return committed(attempt, saved, signal);
    }
    async function save() {
        if (
            flight.current ||
            conflict ||
            revoked ||
            !dirty ||
            phase === "saving" ||
            phase === "checking"
        )
            return;
        const controller = new AbortController();
        flight.current = controller;
        setError("");
        try {
            if (phase === "stale")
                return await readConflict(base!.id, controller.signal);
            const attempt =
                pending.current ?? freeze(place, base, draft, edits.current);
            if (
                marker &&
                attempt.command === "document.create" &&
                !pending.current
            ) {
                try {
                    sessionStorage.setItem(marker, attempt.operationId);
                } catch {
                    setError(
                        "无法保存核对编号。请启用标签页存储后再保存，正文尚未发送。",
                    );
                    return;
                }
            }
            pending.current = attempt;
            if (phase === "unknown")
                await reconcile(attempt, controller.signal);
            else await send(attempt, controller.signal);
        } catch (reason) {
            if (controller.signal.aborted) return;
            if (
                reason instanceof ApiError &&
                [401, 403, 404].includes(reason.status)
            ) {
                setRevoked(true);
                return;
            }
            if (pending.current) setPhase("unknown");
            setError(message(reason));
        } finally {
            flight.current = null;
        }
    }
    return {
        base,
        draft,
        dirty,
        editorKey,
        sourceOpen,
        loadDocument,
        checkAccess,
        phase,
        error,
        revoked,
        conflict,
        resolve,
        edit,
        save,
    };
}

import {
    useEffect,
    useEffectEvent,
    useLayoutEffect,
    useRef,
    useState,
} from "react";
import { useBlocker, useNavigate } from "@tanstack/react-router";
import {
    documentDetail,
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

import {
    authorize,
    basis,
    matchesHead,
    rebase,
    saveMarker,
    type Entry,
    type Draft,
} from "./drafts.ts";
import { replace } from "./draft-store.ts";
import { useJournal } from "./drafts-journal.ts";
import { mergeDraft } from "./merge.ts";
import { useLiveDocument } from "./live.ts";
import { clearMarker, lostSnapshot, type Recovery } from "./drafts-open.tsx";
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
export function useDocumentSession(
    place: Place,
    initial?: DocumentDetail,
    recovery?: Recovery,
    asking = false,
) {
    const { api, refresh } = useLogin();
    const navigate = useNavigate();
    const marker = recovery?.marker;
    const journal = useJournal(recovery);
    const [entries, setEntries] = useState(recovery?.entries ?? []);
    const [damaged, setDamaged] = useState(recovery?.damaged ?? []);
    const [base, setBase] = useState(initial);
    const [queued, setQueued] = useState<DocumentDetail>();
    const [incoming, setIncoming] = useState<Draft["body"]>();
    const [merged, setMerged] = useState(false);
    const explicitRestore = useRef(false);
    const [draft, setDraft] = useState<Draft>(() => initial ?? emptyDraft());
    const latest = useRef(draft);
    const [manual, setManual] = useState(!!recovery?.warning);
    const [composing, updateComposition] = useState(false);
    const [requiresEdit, setRequiresEdit] = useState(false);
    // Keep the last complete input, not the IME preedit or an older save snapshot.
    const composition = useRef<Draft | null>(null);
    const deferredInput = useRef(false);
    const conflictBasis = useRef<Entry["base"]>(null);
    function setComposing(value: boolean) {
        composition.current = value
            ? (composition.current ?? latest.current)
            : null;
        updateComposition(value);
        if (!value && deferredInput.current) {
            deferredInput.current = false;
            persistInput();
        }
    }
    const [sourceEditing, setSourceEditing] = useState(false);
    const [recovering, setRecovering] = useState(false);
    const [dirty, setDirty] = useState(false);
    const [editorKey, setEditorKey] = useState(0);
    const [phase, setPhase] = useState<Phase>("idle");
    const [error, setError] = useState(recovery?.warning ?? "");
    const [revoked, setRevoked] = useState(false);
    const [conflict, setConflict] = useState<DocumentDetail>();
    const pending = useRef<Attempt | null>(null);
    const created = useRef<string | null>(null);
    const token = useRef<string | null>(null);
    const edits = useRef(0);
    const flight = useRef<AbortController | null>(null);
    const source = useRef<{ rich: boolean; resume?: () => void } | null>(null);
    const sourceGeneration = useRef(0);
    function sourceOpen(open: boolean, rich = false) {
        setSourceEditing(open);
        if (open) {
            sourceGeneration.current++;
            source.current ??= { rich };
        } else {
            source.current?.resume?.();
            source.current = null;
        }
    }
    async function loadDocument(
        id: string,
        revision?: number,
        signal?: AbortSignal,
    ) {
        try {
            return await api.get(
                "/documents/" + id + (revision ? "?revision=" + revision : ""),
                documentDetail,
                signal
                    ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
                    : undefined,
            );
        } catch (error) {
            if (
                error instanceof ApiError &&
                [401, 403, 404].includes(error.status)
            )
                setRevoked(true);
            throw error;
        }
    }
    async function verifyAccess(signal: AbortSignal) {
        // Each export authorizes independently; a cancelled dialog's response
        // cannot authorize another download. Only loadDocument handles denial.
        if (base) await loadDocument(base.id, undefined, signal);
    }
    const checkingImages = useRef(false);
    function imageError() {
        if (!base) return;
        // Broken embeds can arrive in a batch. Check their host once, without
        // discarding edits when only the connection failed.
        if (checkingImages.current) return;
        checkingImages.current = true;
        void loadDocument(base.id)
            .catch((reason) => setError(message(reason)))
            .finally(() => {
                checkingImages.current = false;
            });
    }
    function accessError(reason: unknown, host: boolean) {
        if (!(reason instanceof ApiError)) return;
        if (reason.status === 404 && !host) imageError();
        else if ([401, 403, 404].includes(reason.status)) setRevoked(true);
    }
    async function checkAccess(reason: unknown): Promise<never> {
        // A missing respondent or item does not revoke document access.
        if (base && reason instanceof ApiError && reason.status === 404) {
            await loadDocument(base.id);
            // The document is still readable. Refresh choices before allowing
            // the author to resubmit to a member who may have lost access.
            await refresh();
        } else accessError(reason, false);
        throw reason;
    }
    useEffect(
        () => () => {
            flight.current?.abort();
            source.current?.resume?.();
        },
        [],
    );
    const clearing = journal.state === "clearing";
    const blockLeave = (dirty || clearing) && !revoked;
    useBlocker({
        disabled: !blockLeave,
        shouldBlockFn: () => {
            if (
                !window.confirm(
                    clearing
                        ? "尚未清理本机草稿，离开后可能再次看到旧草稿。确定离开？"
                        : "尚有未提交的编辑，确定离开？本机草稿未写入时，离开会丢失修改。",
                )
            )
                return true;
            if (marker && created.current && journal.state === "local")
                clearMarker(marker, created.current);
            return false;
        },
        enableBeforeUnload: blockLeave,
    });
    function edit(change: Partial<Draft>) {
        edits.current++;
        setRequiresEdit(false);
        latest.current = { ...latest.current, ...change };
        setDraft(latest.current);
        setDirty(true);
        if (composition.current) deferredInput.current = true;
        else persistInput();
    }
    function persistInput() {
        // The IME may briefly replace a selection with the saved text. Only
        // compare settled input; leave the last durable branch intact meanwhile.
        if (
            base &&
            !manual &&
            phase === "idle" &&
            !flight.current &&
            !pending.current &&
            !conflict &&
            !conflictBasis.current &&
            matchesHead(latest.current, base)
        ) {
            setDirty(false);
            setMerged(false);
            void journal.clear();
            return;
        }
        const operation = pending.current;
        void journal.persist(
            latest.current,
            conflictBasis.current ?? basis(base),
            operation
                ? { operationId: operation.operationId, later: true }
                : undefined,
        );
    }
    function reset(value: Draft, changed: boolean) {
        setIncoming(undefined);
        setMerged(false);
        explicitRestore.current = false;
        latest.current = value;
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
    // A create followed by more edits can still be on /write with its
    // branch already migrated to the document. Don't open that same scope
    // before deletion, or navigate away if the user resumed editing.
    const destination =
        !initial &&
        base &&
        !dirty &&
        !revoked &&
        !composing &&
        !sourceEditing &&
        journal.state === "empty"
            ? base.id
            : undefined;
    const openCleanDocument = useEffectEvent((id: string) => {
        if (journal.vault.current?.scope.documentId === id)
            void openCreated(id);
    });
    useEffect(() => {
        if (destination) openCleanDocument(destination);
    }, [destination]);
    function resolve(remote: DocumentDetail, keepDraft: boolean) {
        setBase(remote);
        setConflict(undefined);
        conflictBasis.current = null;
        setError("");
        if (!keepDraft) {
            void journal.clear();
            reset(remote, false);
            return;
        }
        const local = rebase(latest.current, remote);
        setManual(true);
        reset(local, true);
        void journal.persist(local, basis(remote));
    }
    async function discardDamaged(item: Recovery["damaged"][number]) {
        if (!window.confirm("确定丢弃这份无法验证的草稿？此操作无法撤销。"))
            return;
        try {
            await replace(item);
            setDamaged((prev) => prev.filter((row) => row !== item));
        } catch {
            setError("无法丢弃草稿，可能已在其他窗口处理。请重新打开。");
        }
    }
    async function recoverEntry(item: Entry, keep: boolean) {
        if (dirty || recovering || !recovery || flight.current) return;
        const controller = new AbortController();
        flight.current = controller;
        setRecovering(true);
        setError("");
        try {
            if (keep) {
                const { scope } = recovery.vault;
                const key = await authorize(api, scope, controller.signal);
                const remote = base
                    ? await readLatest(base.id, controller.signal)
                    : undefined;
                if (
                    remote &&
                    (remote.revision !== base!.revision ||
                        remote.digest !== base!.digest)
                ) {
                    setBase(remote);
                    reset(remote, false);
                    setError("最新修订已变化，请重新比较后再恢复。");
                    return;
                }
                journal.vault.current = { scope, key };
                let local = item.draft;
                let combined = false;
                if (remote) {
                    // The user compared both branches before claiming this
                    // draft. Reconstruct the verified ancestor, never infer it
                    // from a revision number alone or move a retired block ID.
                    if (item.base && item.base.revision < remote.revision) {
                        const ancestor = await loadDocument(
                            remote.id,
                            item.base.revision,
                            controller.signal,
                        );
                        controller.signal.throwIfAborted();
                        if (ancestor.digest === item.base.digest) {
                            const candidate = mergeDraft(
                                ancestor,
                                item.draft,
                                remote,
                            );
                            if (candidate) {
                                local = candidate;
                                combined = true;
                            }
                        }
                    }
                    if (!combined) local = rebase(item.draft, remote);
                }
                if (remote && matchesHead(local, remote)) {
                    // Stamp-checked single transaction: the editor already
                    // shows this exact head. Do not re-encrypt or resubmit it.
                    await replace(item);
                    setManual(false);
                    setRequiresEdit(false);
                } else {
                    if (
                        !(await journal.persist(
                            local,
                            basis(remote),
                            undefined,
                            true,
                            item,
                        ))
                    ) {
                        setError(
                            "草稿无法接管，可能已在其他窗口处理。请重新打开。",
                        );
                        return;
                    }
                    setManual(true);
                    setRequiresEdit(!!item.requiresEdit);
                    reset(local, true);
                    setMerged(combined);
                }
            } else await replace(item);
            setEntries((prev) => prev.filter((row) => row !== item));
        } catch (reason) {
            if (controller.signal.aborted) return;
            if (
                reason instanceof ApiError &&
                [401, 403, 404].includes(reason.status)
            )
                setRevoked(true);
            else setError("无法核对草稿，请检查连接或重新打开。");
        } finally {
            flight.current = null;
            setRecovering(false);
            setPhase("idle");
        }
    }
    function restore(version: DocumentDetail) {
        if (
            !base ||
            dirty ||
            flight.current ||
            !recovery ||
            source.current ||
            composing
        )
            return;
        setError("");
        const restored = rebase(version, base);
        setManual(true);
        reset(restored, true);
        explicitRestore.current = true;
        void journal.persist(restored, basis(base));
    }
    function finish(attempt: Attempt) {
        if (attempt.command === "document.save" && journal.vault.current)
            clearMarker(
                saveMarker(journal.vault.current.scope),
                attempt.operationId,
            );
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
                setPhase(source.current.rich ? "checking" : "source");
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
            setQueued(remote);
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
        let remote = await readLatest(saved.id, signal);
        // Until we leave /write, a reload must recover this exact create,
        // even while a later revision save is in flight.
        if (attempt.command === "document.create") {
            if (
                (composition.current || edits.current !== attempt.edits) &&
                journal.vault.current
            ) {
                const scope = {
                    ...journal.vault.current.scope,
                    documentId: saved.id,
                };
                const generation = sourceGeneration.current;
                const key = await authorize(api, scope, signal);
                if (sourceGeneration.current !== generation)
                    remote = await readLatest(saved.id, signal);
                journal.vault.current = { scope, key };
            }
            created.current = attempt.operationId;
        }
        // An acknowledged write can already have a successor. Its frozen
        // content, not the older editor basis or the latest GET, is the
        // common ancestor of keystrokes made while the reply was pending.
        let acknowledged = remote;
        if (remote.revision !== saved.revision) {
            const version = remote.versions.find(
                (v) => v.revision === saved.revision,
            );
            if (!version) throw new Error("找不到已确认的修订");
            acknowledged = {
                ...remote,
                body: attempt.snapshot.body,
                revision: version.revision,
                digest: version.digest,
                title: version.title,
                updatedAt: version.createdAt,
            };
            setQueued(remote);
        }
        finish(attempt);
        explicitRestore.current = false;
        setMerged(false);
        setBase(acknowledged);
        if (
            composition.current ||
            (edits.current !== attempt.edits &&
                !matchesHead(latest.current, acknowledged))
        ) {
            if (composition.current) deferredInput.current = true;
            else
                void journal.persist(
                    latest.current,
                    basis(acknowledged),
                    undefined,
                    true,
                );
            return;
        }
        void journal.clear();
        setManual(false);
        latest.current = acknowledged;
        setDraft(acknowledged);
        setDirty(false);
        if (!initial && !journal.vault.current?.scope.documentId)
            await openCreated(saved.id);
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
                setManual(true);
                void journal.persist(
                    composition.current ?? latest.current,
                    basis(base),
                );
                setRequiresEdit(edits.current === attempt.edits);
                setError(lostSnapshot);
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
                void journal.persist(
                    composition.current ?? latest.current,
                    basis(base),
                );
                if (!creating && reason.code === "DOCUMENT_STALE")
                    return readConflict(attempt.target, signal);
                setManual(true);
                setError(message(reason));
                return;
            }
            return reconcile(attempt, signal);
        }
        signal.throwIfAborted();
        return committed(attempt, saved, signal);
    }
    async function save(automatic = false) {
        if (
            !recovery ||
            requiresEdit ||
            composition.current ||
            source.current ||
            recovering ||
            (automatic &&
                (!base ||
                    manual ||
                    entries.length > 0 ||
                    phase !== "idle" ||
                    pending.current)) ||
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
            if (!pending.current) {
                pending.current = attempt;
                setPhase("saving");
                const persisted = await journal.persist(
                    draft,
                    basis(base),
                    { operationId: attempt.operationId, later: false },
                    true,
                );
                controller.signal.throwIfAborted();
                let marked = false;
                if (
                    automatic &&
                    (composition.current ||
                        source.current ||
                        edits.current !== attempt.edits)
                ) {
                    pending.current = null;
                    setPhase("idle");
                    if (composition.current) {
                        deferredInput.current = true;
                        void journal.persist(composition.current, basis(base));
                    } else if (base && matchesHead(latest.current, base)) {
                        setDirty(false);
                        void journal.clear();
                    } else
                        void journal.persist(
                            composition.current ?? latest.current,
                            basis(base),
                        );
                    return;
                }
                const fallback =
                    attempt.command === "document.create"
                        ? marker
                        : !persisted && journal.vault.current
                          ? saveMarker(journal.vault.current.scope)
                          : undefined;
                if (fallback) {
                    try {
                        sessionStorage.setItem(fallback, attempt.operationId);
                        marked = true;
                    } catch {
                        /* IndexedDB can still retain the operation. */
                    }
                }
                if (!persisted && !marked) {
                    pending.current = null;
                    setManual(true);
                    setPhase("idle");
                    setError(
                        "无法保存核对编号。正文尚未发送，请复制草稿并检查浏览器存储。",
                    );
                    return;
                }
            }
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
            if (pending.current) {
                setManual(true);
                setPhase("unknown");
            }
            setError(message(reason));
        } finally {
            flight.current = null;
        }
    }
    // A signal only schedules a fresh authorized read. A racing write owns
    // the basis until its receipt is known. In retry mode the previous
    // operation is fenced absent, so a newer head supersedes that retry.
    const paused =
        asking ||
        composing ||
        sourceEditing ||
        recovering ||
        (phase !== "idle" && phase !== "retry");
    // Network wakeups may precede the final IME input or the closing of a
    // dialog. Coalesce them, then consume once against the current phase.
    const [wakePending, setWakePending] = useState(false);
    const resumeCheck = useEffectEvent(() => {
        setWakePending(false);
        if (phase === "unknown" || phase === "stale") void save();
    });
    useEffect(() => {
        if (wakePending && !composing && !sourceEditing && !recovering)
            resumeCheck();
    }, [wakePending, composing, sourceEditing, recovering]);
    const offline = useLiveDocument(
        api,
        revoked ? undefined : (queued ?? conflict ?? base),
        paused ||
            !recovery ||
            !!queued ||
            (!dirty && !!entries.length) ||
            requiresEdit,
        setQueued,
        () => {
            flight.current?.abort();
            source.current?.resume?.();
            setRevoked(true);
        },
        () => {
            // Neither branch submits a document: stale retries only the
            // authorized GET; unknown verifies the existing operation ID.
            if (phase === "unknown" || phase === "stale") setWakePending(true);
        },
    );
    const integrate = useEffectEvent((remote: DocumentDetail) => {
        if (!base || remote.id !== base.id || remote.revision <= base.revision)
            return;
        if (phase === "retry" && pending.current) finish(pending.current);
        const local = latest.current;
        const next =
            conflict || explicitRestore.current
                ? undefined
                : mergeDraft(base, local, remote);
        if (!next) {
            conflictBasis.current = basis(base);
            setConflict(remote);
            setManual(true);
            if (!conflict) void journal.persist(local, basis(base));
            return;
        }
        const changed = !matchesHead(next, remote);
        latest.current = next;
        setIncoming(next.body);
        setBase(remote);
        setDraft(next);
        setMerged(changed);
        setDirty(changed);
        if (changed) void journal.persist(next, basis(remote));
        else if (dirty) {
            setManual(false);
            void journal.clear();
        }
    });
    useLayoutEffect(() => {
        if (!queued || paused || revoked) return;
        integrate(queued);
        setQueued(undefined);
    }, [queued, paused, revoked]);
    const autoSave = useEffectEvent(() => {
        void save(true);
    });
    const auto =
        !!recovery &&
        !!base &&
        dirty &&
        !manual &&
        !composing &&
        !sourceEditing &&
        !recovering &&
        !conflict &&
        !revoked &&
        phase === "idle" &&
        !entries.length &&
        !!draft.title.trim();
    useEffect(() => {
        if (!auto) return;
        const timer = setTimeout(autoSave, 1600);
        return () => clearTimeout(timer);
    }, [auto, draft]);
    return {
        entries,
        damaged,
        discardDamaged,
        verifyAccess,
        imageError,
        accessError,
        recoverEntry,
        recovering,
        restore,
        manual,
        requiresEdit,
        composing,
        setComposing,
        sourceEditing,
        storage: journal.state,
        base,
        draft,
        dirty,
        editorKey,
        incoming,
        offline,
        merged,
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

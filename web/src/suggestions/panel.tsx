import { useEffect, useRef, useState } from "react";
import type { DocumentDetail, Source } from "../../../shared/documents.ts";
import { receipt } from "../../../shared/items.ts";
import {
    suggestionPage,
    type SuggestionCommand,
    type SuggestionPage,
} from "../../../shared/suggestions.ts";
import { ApiError, message } from "../api.ts";
import { useLogin } from "../identity/session.tsx";
import { Notice } from "../ui.tsx";
import { uuid } from "../uuid.ts";
import "./panel.css";

type Props = {
    doc: DocumentDetail;
    clean: boolean;
    selection?: Omit<Source, "revision" | "documentId">;
};
export function SuggestionPanel(props: Props) {
    const { session } = useLogin();
    const { doc } = props;
    const workspace = session.workspaces.find((w) => w.id === doc.workspaceId);
    if (
        !workspace ||
        (doc.projectId &&
            !workspace.projects.some((p) => p.id === doc.projectId))
    )
        return null;
    return (
        <Panel
            key={`${session.epoch}:${session.user.id}:${doc.id}`}
            {...props}
        />
    );
}

function Panel({ doc, clean, selection }: Props) {
    const { api, session } = useLogin();
    const [open, setOpen] = useState(false);
    const [view, setView] = useState<"pending" | "closed">("pending");
    const [before, setBefore] = useState("");
    const [reload, setReload] = useState(0);
    const [page, setPage] = useState<SuggestionPage>();
    const [draft, setDraft] = useState<{
        source: Source;
        digest: string;
        replacement: string;
    }>();
    const [error, setError] = useState("");
    const [failure, setFailure] = useState("");
    const [conflicts, setConflicts] = useState<Record<string, string>>({});
    const feedback = useRef<HTMLParagraphElement>(null);
    const [status, setStatus] = useState("");
    const [retry, setRetry] = useState<SuggestionCommand>();
    const [busy, setBusy] = useState(false);
    const [revoked, setRevoked] = useState(false);
    const path = `/documents/${doc.id}/suggestions`;
    const members = session.workspaces.find(
        (w) => w.id === doc.workspaceId,
    )?.members;
    const person = (id: string) =>
        members?.find((m) => m.id === id)?.handle ?? "原成员";
    const request = useRef<AbortController | null>(null);
    const input = useRef<HTMLInputElement>(null);
    useEffect(() => {
        if (status) feedback.current?.focus({ preventScroll: true });
    }, [status]);
    const refresh = () => setReload((n) => n + 1);
    useEffect(() => () => request.current?.abort(), []);
    useEffect(() => {
        if (!open || revoked) return;
        const controller = new AbortController();
        const params = new URLSearchParams({ view });
        if (before) params.set("before", before);
        setError("");
        api.get(
            `${path}?${params}`,
            suggestionPage,
            AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
        )
            .then((value) => {
                if (!controller.signal.aborted) setPage(value);
            })
            .catch((e) => {
                if (controller.signal.aborted) return;
                setPage(undefined);
                if (e instanceof ApiError && [401, 403, 404].includes(e.status))
                    setRevoked(true);
                else setError(message(e));
            });
        window.addEventListener("focus", refresh);
        return () => {
            controller.abort();
            window.removeEventListener("focus", refresh);
        };
    }, [api, path, doc.revision, view, before, open, reload, revoked]);
    useEffect(() => {
        if (draft) input.current?.focus();
    }, [draft?.source]);
    function changePage(next: typeof view, cursor = "") {
        setPage(undefined);
        setBefore(cursor);
        setView(next);
        setFailure("");
        refresh();
    }
    async function send(command: SuggestionCommand) {
        if (request.current) return;
        const controller = new AbortController();
        request.current = controller;
        setBusy(true);
        setStatus("");
        setFailure("");
        const deciding = "suggestionId" in command;
        try {
            const result = await api.post(
                path + (deciding ? "/decisions" : ""),
                command,
                receipt,
                undefined,
                AbortSignal.any([
                    controller.signal,
                    AbortSignal.timeout(15000),
                ]),
            );
            if (controller.signal.aborted) return;
            setRetry(undefined);
            if (!deciding) {
                setDraft(undefined);
                setStatus(`建议已提交，依据修订 ${result.revision}。`);
                changePage("pending");
            } else {
                const accepted = command.decision === "accept";
                setStatus(
                    accepted
                        ? `已采纳，写入修订 ${result.revision}。`
                        : "已拒绝，原文未改动。",
                );
                setPage(
                    (value) =>
                        value && {
                            ...value,
                            rows: value.rows.filter(
                                (row) => row.id !== command.suggestionId,
                            ),
                        },
                );
                refresh();
                if (accepted)
                    window.dispatchEvent(
                        new CustomEvent("siddhi:document-updated", {
                            detail: doc.id,
                        }),
                    );
            }
        } catch (e) {
            if (controller.signal.aborted) return;
            if (e instanceof ApiError && [401, 404].includes(e.status)) {
                setRevoked(true);
                setPage(undefined);
                setDraft(undefined);
                setRetry(undefined);
                return;
            }
            if (!(e instanceof ApiError) || e.status >= 500) {
                setRetry(command);
                return;
            }
            setRetry(undefined);
            if (deciding && e.code === "SUGGESTION_CONFLICT") {
                setConflicts((previous) => ({
                    ...previous,
                    [command.suggestionId]: message(e),
                }));
            } else setFailure(message(e));
            if (e.code === "DOCUMENT_STALE")
                window.dispatchEvent(
                    new CustomEvent("siddhi:document-updated", {
                        detail: doc.id,
                    }),
                );
            if (e.code === "SUGGESTION_STALE" || e.status === 403) refresh();
        } finally {
            request.current = null;
            if (!controller.signal.aborted) setBusy(false);
        }
    }
    if (revoked) return <Notice>文档不可用，请返回文档列表。</Notice>;
    const locked = busy || !!retry;
    const stale =
        draft &&
        (draft.source.revision !== doc.revision || draft.digest !== doc.digest);
    return (
        <details
            className="suggestion-panel"
            onToggle={(e) => {
                if (e.currentTarget === e.target) setOpen(e.currentTarget.open);
            }}
        >
            <summary>修订建议</summary>
            {open && (
                <div className="stack" aria-busy={busy}>
                    {draft ? (
                        <div className="stack">
                            <p className="prose-text">
                                修订 {draft.source.revision} · 原文：
                                {draft.source.quote}
                            </p>
                            <label>
                                替换为（留空删除选区）
                                <input
                                    ref={input}
                                    maxLength={4096}
                                    value={draft.replacement}
                                    disabled={locked}
                                    onChange={(e) =>
                                        setDraft({
                                            ...draft,
                                            replacement: e.target.value,
                                        })
                                    }
                                />
                            </label>
                            {stale && (
                                <Notice>
                                    原文已有更新。请取消后重新选择当前正文。
                                </Notice>
                            )}
                            <div className="row wrap">
                                <button
                                    type="button"
                                    className="primary"
                                    disabled={
                                        locked ||
                                        !clean ||
                                        !!stale ||
                                        draft.replacement === draft.source.quote
                                    }
                                    onClick={() =>
                                        send({ ...draft, operationId: uuid() })
                                    }
                                >
                                    提交建议
                                </button>
                                <button
                                    type="button"
                                    disabled={locked}
                                    onClick={() => {
                                        setDraft(undefined);
                                        setFailure("");
                                    }}
                                >
                                    取消建议
                                </button>
                            </div>
                        </div>
                    ) : (
                        <div className="row wrap">
                            <button
                                type="button"
                                disabled={locked || !clean || !selection}
                                onClick={() => {
                                    if (selection)
                                        setDraft({
                                            source: {
                                                ...selection,
                                                documentId: doc.id,
                                                revision: doc.revision,
                                            },
                                            digest: doc.digest,
                                            replacement: selection.quote,
                                        });
                                }}
                            >
                                为选区提建议
                            </button>
                            <span className="meta">
                                {!clean
                                    ? "请先保存正文。"
                                    : !selection
                                      ? "在正文同一段内选中文字。"
                                      : "提交建议不会直接修改正文。"}
                            </span>
                        </div>
                    )}
                    {status && (
                        <p role="status" ref={feedback} tabIndex={-1}>
                            {status}
                        </p>
                    )}
                    {retry && (
                        <div className="row wrap">
                            <Notice>结果未知，请核对原操作。</Notice>
                            <button
                                type="button"
                                disabled={busy}
                                onClick={() => send(retry)}
                            >
                                按原操作重试
                            </button>
                        </div>
                    )}
                    {failure && <Notice>{failure}</Notice>}
                    <div className="row wrap">
                        <label>
                            建议列表
                            <select
                                value={view}
                                disabled={locked}
                                onChange={(e) =>
                                    changePage(
                                        e.target.value === "closed"
                                            ? "closed"
                                            : "pending",
                                    )
                                }
                            >
                                <option value="pending">待处理</option>
                                <option value="closed">已处理</option>
                            </select>
                        </label>
                        <button
                            type="button"
                            disabled={busy}
                            onClick={() => changePage(view)}
                        >
                            刷新建议
                        </button>
                    </div>
                    {error ? (
                        <Notice>{error}</Notice>
                    ) : !page ? (
                        <p role="status">正在读取建议…</p>
                    ) : !page.rows.length ? (
                        <p>
                            {before
                                ? "本页已处理完，请刷新。"
                                : view === "pending"
                                  ? "暂无待处理建议。"
                                  : "暂无处理记录。"}
                        </p>
                    ) : null}
                    {page && !page.canDecide && view === "pending" && (
                        <p className="meta">由文档创建人决定是否采纳。</p>
                    )}
                    {page?.rows.map((row) => {
                        const { source, id } = row;
                        const block = doc.body.content.findIndex(
                            (b) => b.attrs.blockId === source.blockId,
                        );
                        return (
                            <section
                                className="stack"
                                key={id}
                                aria-label={`${person(row.authorId)} 的建议`}
                            >
                                <p>
                                    <strong>{person(row.authorId)}</strong> ·
                                    修订 {source.revision} ·{" "}
                                    {block < 0
                                        ? "原段已移除"
                                        : `当前第 ${block + 1} 段`}{" "}
                                    · 原位置 {source.start + 1}–{source.end}
                                </p>
                                <p className="prose-text">
                                    原文：<del>{source.quote}</del>
                                </p>
                                <p className="prose-text">
                                    替换：
                                    {row.replacement ? (
                                        <ins>{row.replacement}</ins>
                                    ) : (
                                        "删除选区"
                                    )}
                                </p>
                                {row.decision && row.decidedBy ? (
                                    <p className="meta">
                                        {person(row.decidedBy)} ·{" "}
                                        {row.decision === "accept"
                                            ? "已采纳"
                                            : "已拒绝"}{" "}
                                        · 修订 {row.decidedRevision}
                                    </p>
                                ) : (
                                    page.canDecide && (
                                        <div className="row wrap">
                                            {(
                                                ["accept", "reject"] as const
                                            ).map((decision) => (
                                                <button
                                                    key={decision}
                                                    type="button"
                                                    disabled={
                                                        locked ||
                                                        (decision ===
                                                            "accept" &&
                                                            (!clean ||
                                                                !!conflicts[
                                                                    id
                                                                ]))
                                                    }
                                                    onClick={() =>
                                                        send({
                                                            operationId: uuid(),
                                                            suggestionId: id,
                                                            digest: row.digest,
                                                            revision:
                                                                source.revision,
                                                            decision,
                                                        })
                                                    }
                                                >
                                                    {decision === "accept"
                                                        ? "采纳建议"
                                                        : "拒绝建议"}
                                                </button>
                                            ))}
                                        </div>
                                    )
                                )}
                                {!row.decision && conflicts[id] && (
                                    <Notice>{conflicts[id]}</Notice>
                                )}
                            </section>
                        );
                    })}
                    {page?.next && (
                        <button
                            type="button"
                            disabled={locked}
                            onClick={() => changePage(view, page.next!)}
                        >
                            下一页建议
                        </button>
                    )}
                </div>
            )}
        </details>
    );
}

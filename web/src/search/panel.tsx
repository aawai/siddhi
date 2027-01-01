import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Link } from "@tanstack/react-router";
import { Search } from "lucide-react";
import type { Workspace } from "../../../shared/identity.ts";
import {
    maxQueryLength,
    searchResponse,
    type SearchResponse,
} from "../../../shared/search.ts";
import { message } from "../api.ts";
import { useLogin } from "../identity/session.tsx";
import { Dialog, Notice } from "../ui.tsx";
import "./panel.css";

const labels = { document: "文档", item: "事项", decision: "正式决定" };
const pageSize = 20;

function Results({
    workspaceId,
    q,
    offset,
    changePage,
    close,
}: {
    workspaceId: string;
    q: string;
    offset: number;
    changePage: (offset: number) => void;
    close: () => void;
}) {
    const { api } = useLogin();
    const [result, setResult] = useState<SearchResponse>();
    const [error, setError] = useState("");
    const [attempt, retry] = useState(0);
    useEffect(() => {
        const ctrl = new AbortController();
        const params = new URLSearchParams({
            q,
            offset: String(offset),
            limit: String(pageSize),
        });
        const timer = window.setTimeout(async () => {
            try {
                const data = await api.get(
                    `/workspaces/${workspaceId}/search?${params}`,
                    searchResponse,
                    AbortSignal.any([ctrl.signal, AbortSignal.timeout(15000)]),
                );
                if (!ctrl.signal.aborted) setResult(data);
            } catch (reason) {
                if (!ctrl.signal.aborted) setError(message(reason));
            }
        }, 180);
        return () => {
            clearTimeout(timer);
            ctrl.abort();
        };
    }, [api, workspaceId, q, offset, attempt]);
    if (error)
        return (
            <>
                <Notice>{error}</Notice>
                <button
                    type="button"
                    onClick={() => {
                        setError("");
                        retry((n) => n + 1);
                    }}
                >
                    重新搜索
                </button>
            </>
        );
    if (!result)
        return (
            <p role="status" className="muted">
                正在搜索…
            </p>
        );
    const { count, hits } = result;
    return (
        <>
            <div className="row between">
                <span role="status" className="muted">
                    {count ? `共 ${count} 条结果` : "没有找到匹配内容"}
                </span>
                {(offset > 0 || count > pageSize) && (
                    <div className="row">
                        <button
                            type="button"
                            disabled={!offset}
                            onClick={() => changePage(offset - pageSize)}
                        >
                            上一页
                        </button>
                        <button
                            type="button"
                            disabled={offset + hits.length >= count}
                            onClick={() => changePage(offset + pageSize)}
                        >
                            下一页
                        </button>
                    </div>
                )}
            </div>
            {!!hits.length && (
                <div className="search-results">
                    {hits.map(
                        ({
                            kind,
                            id,
                            title,
                            excerpt,
                            decisionId,
                            revision,
                            blockId,
                            start,
                            end,
                        }) => {
                            const body = (
                                <>
                                    <strong>
                                        <span>{labels[kind]}</span>
                                        {title}
                                    </strong>
                                    <span>{excerpt}</span>
                                </>
                            );
                            return kind === "document" ? (
                                <Link
                                    key={blockId ? `${id}/${blockId}` : id}
                                    to="/documents/$id"
                                    params={{ id }}
                                    search={
                                        blockId &&
                                        start !== null &&
                                        end !== null
                                            ? { revision, blockId, start, end }
                                            : {}
                                    }
                                    onClick={close}
                                >
                                    {body}
                                </Link>
                            ) : (
                                <Link
                                    key={decisionId ?? id}
                                    to="/items/$id"
                                    params={{ id }}
                                    hash={
                                        decisionId
                                            ? `decision-${decisionId}`
                                            : ""
                                    }
                                    onClick={close}
                                >
                                    {body}
                                </Link>
                            );
                        },
                    )}
                </div>
            )}
        </>
    );
}

function SearchDialog({
    workspace,
    close,
}: {
    workspace: Workspace;
    close: () => void;
}) {
    const [value, setValue] = useState("");
    const [composing, setComposing] = useState(false);
    const [offset, setOffset] = useState(0);
    const input = useRef<HTMLInputElement>(null);
    const q = value.trim();
    function keys(event: KeyboardEvent<HTMLDivElement>) {
        // Portal events bubble through the rail too; Escape belongs to the dialog.
        event.stopPropagation();
        if (
            event.key === "Escape" &&
            !composing &&
            !event.nativeEvent.isComposing
        ) {
            event.preventDefault();
            close();
            return;
        }
        if (
            event.nativeEvent.isComposing ||
            composing ||
            event.altKey ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey
        )
            return;
        const fromInput = event.target === input.current;
        if (!fromInput && !(event.target instanceof HTMLAnchorElement)) return;
        const links =
            event.currentTarget.querySelectorAll<HTMLAnchorElement>(
                ".search-results a",
            );
        if (!links.length) return;
        if (event.key === "Enter" && fromInput) {
            event.preventDefault();
            links[0].click();
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const index = Array.from(links).findIndex(
                (a) => a === event.target,
            );
            const next =
                index < 0
                    ? event.key === "ArrowDown"
                        ? 0
                        : links.length - 1
                    : index + (event.key === "ArrowDown" ? 1 : -1);
            (links[next] ?? input.current)?.focus();
        }
    }
    return (
        <Dialog title="搜索" onClose={close}>
            <div className="stack search-panel" onKeyDown={keys}>
                <label>
                    在「{workspace.name}」中搜索
                    <input
                        ref={input}
                        type="search"
                        placeholder="文档、事项或正式决定"
                        maxLength={maxQueryLength}
                        autoComplete="off"
                        value={value}
                        onCompositionStart={() => setComposing(true)}
                        onCompositionEnd={() => setComposing(false)}
                        onChange={(e) => {
                            setValue(e.target.value);
                            setOffset(0);
                        }}
                    />
                </label>
                {q && !composing ? (
                    <Results
                        key={`${workspace.id}/${workspace.role}/${workspace.projects.map((p) => p.id).join(":")}/${q}/${offset}`}
                        q={q}
                        workspaceId={workspace.id}
                        offset={offset}
                        close={close}
                        changePage={(n) => {
                            setOffset(n);
                            input.current?.focus();
                        }}
                    />
                ) : (
                    <p className="muted">
                        可输入单字或连续短语，用方向键选择，回车打开。
                    </p>
                )}
            </div>
        </Dialog>
    );
}

export function SearchPanel({ workspace }: { workspace: Workspace }) {
    const [open, setOpen] = useState(false);
    useEffect(() => {
        function shortcut(e: globalThis.KeyboardEvent) {
            if (
                e.key !== "/" ||
                e.defaultPrevented ||
                e.isComposing ||
                e.repeat ||
                e.ctrlKey ||
                e.metaKey ||
                e.altKey ||
                e.shiftKey
            )
                return;
            if (
                e.target instanceof HTMLElement &&
                (e.target.isContentEditable ||
                    e.target.closest(
                        'input,textarea,select,[role="textbox"],[role="combobox"]',
                    ))
            )
                return;
            if (
                document.querySelector("dialog[open]") ||
                location.pathname.endsWith("/review")
            )
                return;
            e.preventDefault();
            setOpen(true);
        }
        function hide() {
            if (document.hidden) setOpen(false);
        }
        window.addEventListener("keydown", shortcut);
        document.addEventListener("visibilitychange", hide);
        return () => {
            window.removeEventListener("keydown", shortcut);
            document.removeEventListener("visibilitychange", hide);
        };
    }, []);
    return (
        <>
            <button
                type="button"
                className="rail-link"
                aria-keyshortcuts="/"
                aria-haspopup="dialog"
                onClick={() => setOpen(true)}
            >
                <Search />
                搜索
                <kbd aria-hidden="true" className="search-key">
                    /
                </kbd>
            </button>
            {open &&
                createPortal(
                    <SearchDialog
                        key={workspace.id}
                        workspace={workspace}
                        close={() => setOpen(false)}
                    />,
                    document.body,
                )}
        </>
    );
}

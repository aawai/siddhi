import { useBlocker } from "@tanstack/react-router";
import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import {
    ArrowLeft,
    ChevronLeft,
    ChevronRight,
    PanelLeft,
    RefreshCw,
    Search,
} from "lucide-react";
import {
    reviewPage,
    reviewReasons,
    reviewResults,
    type ReviewAction,
    type ReviewEntry,
    type ReviewFilter,
    type ReviewPage,
    type ReviewResult,
    type ReviewRow,
} from "../../../shared/reviews.ts";
import { ApiError, message } from "../api.ts";
import { useLogin } from "../identity/session.tsx";
import type { Place } from "../resource.tsx";
import { Dialog, Notice } from "../ui.tsx";
import { uuid } from "../uuid.ts";
import { Source } from "./source.tsx";
import "./desk.css";

const actions: Record<ReviewAction, string> = {
    answer: "追加答复",
    decide: "确认决定",
    maintain: "维持原判",
    reopen: "重新打开",
    conflict: "标记答复冲突",
    comment: "评论",
};
const filters: Record<ReviewFilter, string> = {
    pending: "待处理",
    unanswered: "待答复",
    attention: "需复核",
    answered: "待决定",
    decided: "已决定",
    all: "全部",
};
type Draft = { row: ReviewRow; entry: ReviewEntry };
type Outcome = { draft: Draft; result: ReviewResult; unknown: boolean };
type Restricted = { operationId: string; status: "成功" | "失败" | "结果未知" };
const pageSize = 50;
const qid = (row: ReviewRow) => row.basis.questionId;
const keyOf = (row: ReviewRow, action: ReviewAction) => qid(row) + action;
function allowed(row: ReviewRow, actor: string) {
    const choices: ReviewAction[] = [];
    if (row.respondentId === actor) choices.push("answer");
    if (row.ownerId === actor) {
        if (!row.needsAnswer) choices.unshift("decide");
        if (row.decision && !row.needsAnswer && !row.staleDecision)
            choices.push("maintain");
        choices.push("reopen");
        if (row.answer || row.unorderedAnswers) choices.push("conflict");
    }
    choices.push("comment");
    return choices;
}
function compare(row: ReviewRow) {
    return (
        <>
            <p>
                事项 v{row.basis.revision} ·{" "}
                {row.basis.sourceRevision
                    ? `原文修订 ${row.basis.sourceRevision}`
                    : "无文档"}
            </p>
            <p>{row.quote}</p>
            <p>
                答复：
                {row.unorderedAnswers
                    ? "升级前答复先后不明"
                    : (row.answer?.body ?? "未答复")}
            </p>
            <p>决定：{row.decision?.body ?? "未决定"}</p>
        </>
    );
}
function externalLabel(value: string | null) {
    if (!value || value.length <= 20) return value;
    return (
        <span title={value}>
            {value.slice(0, 8)}…{value.slice(-4)}
        </span>
    );
}
export function ReviewDesk({ workspace, project }: Place) {
    const { session } = useLogin();
    return (
        <Desk
            key={[
                session.user.id,
                session.epoch,
                workspace.id,
                project?.id,
            ].join(":")}
            workspace={workspace}
            project={project}
        />
    );
}
function Desk({ workspace, project }: Place) {
    const { api, session, refresh: refreshSession } = useLogin();
    const grants = useMemo(
        () => new Set(workspace.projects.map((p) => p.id)),
        [workspace.projects],
    );
    const grantKey = useMemo(() => [...grants].sort().join(":"), [grants]);
    const actor = session.user.id;
    const [filter, setFilter] = useState<ReviewFilter>("pending");
    const [query, setQuery] = useState("");
    const [offset, setOffset] = useState(0);
    const [refresh, setRefresh] = useState(0);
    const [loaded, setPage] = useState<{ offset: number; page: ReviewPage }>();
    const page = loaded?.offset === offset ? loaded.page : undefined;
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [current, setCurrent] = useState("");
    const [cursor, setCursor] = useState("");
    const [collapsed, setCollapsed] = useState(false);
    const [pane, setPane] = useState<"queue" | "source" | "process">("queue");
    const [dialog, setDialog] = useState<
        "help" | "batch" | "receipts" | "jump"
    >();
    const [jump, setJump] = useState("");
    const [drafts, setDrafts] = useState<Record<string, Draft>>({});
    const [selected, setSelected] = useState<Record<string, ReviewAction>>({});
    const [staged, setStaged] = useState<Record<string, Draft>>({});
    const [outcomes, setOutcomes] = useState<Outcome[]>([]);
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState("");
    const [revoked, setRevoked] = useState(false);
    const [restricted, setRestricted] = useState<Restricted[]>([]);
    const [unavailable, setUnavailable] = useState<ReadonlySet<string>>(
        () => new Set<string>(),
    );
    const [missed, setMissed] = useState<Draft[]>();
    const input = useRef<HTMLTextAreaElement>(null);
    const title = useRef<HTMLHeadingElement>(null);
    const search = useRef<HTMLInputElement>(null);
    const list = useRef<HTMLDivElement>(null);
    const body = useRef<HTMLDivElement>(null);
    const composing = useRef(false);
    const focus = useRef<"title" | "input" | "queue" | "search" | null>(null);
    const request = useRef<{
        target: string;
        advance: boolean;
        previous?: string;
        position?: number;
    }>({ target: "", advance: false });
    // Recheck every retained snapshot, including off-page drafts and responses
    // that arrive after revocation. Never use the current filter as an ACL.
    useLayoutEffect(() => {
        const denied = (r: ReviewRow) =>
            unavailable.has(r.basis.itemId) ||
            (!!r.projectId && !grants.has(r.projectId));
        if (loaded?.page.rows.some(denied)) setPage(undefined);
        if (Object.values(drafts).some((d) => denied(d.row)))
            setDrafts(
                Object.fromEntries(
                    Object.entries(drafts).filter(([, d]) => !denied(d.row)),
                ),
            );
        if (Object.values(staged).some((d) => denied(d.row)))
            setStaged(
                Object.fromEntries(
                    Object.entries(staged).filter(([, d]) => !denied(d.row)),
                ),
            );
        const hidden = outcomes.filter((o) => denied(o.draft.row));
        if (hidden.length) {
            setRestricted((old) => [
                ...old,
                ...hidden.map(({ result, unknown }): Restricted => ({
                    operationId: result.operationId,
                    status: result.ok ? "成功" : unknown ? "结果未知" : "失败",
                })),
            ]);
            setOutcomes(outcomes.filter((o) => !denied(o.draft.row)));
        }
        if (missed?.some((d) => denied(d.row))) {
            const remaining = missed.filter((d) => !denied(d.row));
            setRestricted((old) => [
                ...old,
                ...missed
                    .filter((d) => denied(d.row))
                    .map((d): Restricted => ({
                        operationId: d.entry.operationId,
                        status: "结果未知",
                    })),
            ]);
            setMissed(remaining.length ? remaining : undefined);
        }
    }, [grants, unavailable, loaded, drafts, staged, outcomes, missed]);
    const dirty =
        Object.values(drafts).some((d) => d.entry.body.length > 0) ||
        !!missed ||
        busy;
    useBlocker({
        disabled: revoked,
        shouldBlockFn: ({ current, next }) =>
            dirty &&
            current.pathname !== next.pathname &&
            !window.confirm("复核中有未提交的内容，确定放弃并离开？"),
        enableBeforeUnload: () => dirty,
    });
    const removeItem = useCallback((itemId: string) => {
        setUnavailable((old) => new Set(old).add(itemId));
        setPage(undefined);
        setNotice("此事项已不可用，已保留其他事项的草稿。");
        setRefresh((n) => n + 1);
    }, []);
    const name = (id: string) =>
        workspace.members.find((m) => m.id === id)?.handle ?? "已离开成员";
    const rows = page?.rows ?? [];
    const index = rows.findIndex((row) => qid(row) === current);
    const row = rows[index];
    const choices = row ? allowed(row, actor) : [];
    const action = choices.includes(selected[current])
        ? selected[current]
        : choices[0];
    const key = row ? keyOf(row, action) : "";
    const draft = drafts[key];
    const stale =
        !!draft &&
        (draft.entry.basis.digest !== row?.basis.digest ||
            draft.entry.basis.revision !== row?.basis.revision);
    const canSubmit =
        !busy &&
        !loading &&
        !stale &&
        !row?.staleSource &&
        !!draft?.entry.body.trim() &&
        !missed;
    const batch = Object.values(staged);
    const reload = () => setRefresh((n) => n + 1);
    const reset = () => {
        request.current = { target: "", advance: false };
        setOffset(0);
        setCurrent("");
        setCursor("");
        setPane("queue");
        setPage(undefined);
        if (list.current) list.current.scrollTop = 0;
        reload();
    };
    useEffect(() => {
        const controller = new AbortController();
        const params = new URLSearchParams({
            filter,
            offset: String(offset),
            limit: String(pageSize),
            q: query,
        });
        if (project) params.set("projectId", project.id);
        setLoading(true);
        const timer = setTimeout(
            () => {
                void api
                    .get(
                        `/workspaces/${workspace.id}/reviews?${params}`,
                        reviewPage,
                        AbortSignal.any([
                            controller.signal,
                            AbortSignal.timeout(15000),
                        ]),
                    )
                    .then(
                        (value) => {
                            if (controller.signal.aborted) return;
                            if (offset && !value.rows.length) {
                                setOffset(Math.max(0, offset - pageSize));
                                return;
                            }
                            setUnavailable((old) => {
                                if (!old.size) return old;
                                const next = new Set(old);
                                for (const r of value.rows)
                                    next.delete(r.basis.itemId);
                                return next.size === old.size ? old : next;
                            });
                            setPage({ offset, page: value });
                            setLoading(false);
                            setError("");
                            const { target, advance, previous, position } =
                                request.current;
                            const previousIndex = value.rows.findIndex(
                                (r) => qid(r) === previous,
                            );
                            // If submission dropped the row from this filter, its successor
                            // now occupies the same slot, including at the page boundary.
                            const slot =
                                previousIndex >= 0
                                    ? previousIndex + 1
                                    : (position ?? offset) - offset;
                            const chosen =
                                value.rows.find((r) => qid(r) === target) ??
                                (advance ? value.rows[slot] : undefined);
                            if (
                                advance &&
                                !chosen &&
                                offset + value.rows.length < value.total
                            ) {
                                request.current = {
                                    target: "",
                                    advance: true,
                                    position: offset + pageSize,
                                };
                                setOffset(offset + pageSize);
                                setLoading(true);
                                return;
                            }
                            const fallback = advance
                                ? value.rows.at(-1)
                                : value.rows[0];
                            setCurrent((old) =>
                                chosen
                                    ? qid(chosen)
                                    : value.rows.some((r) => qid(r) === old)
                                      ? old
                                      : fallback
                                        ? qid(fallback)
                                        : "",
                            );
                            if (advance) {
                                setNotice(
                                    chosen
                                        ? "已保存，已跳转下一条"
                                        : "已保存，当前队列没有下一条",
                                );
                                focus.current = chosen ? "title" : null;
                            }
                            if (!value.rows.length) setPane("queue");
                            request.current = { target: "", advance: false };
                        },
                        (reason) => {
                            if (controller.signal.aborted) return;
                            setLoading(false);
                            setError(message(reason));
                            if (
                                reason instanceof ApiError &&
                                reason.status === 404
                            )
                                setRevoked(true);
                        },
                    );
            },
            query ? 160 : 0,
        );
        return () => {
            clearTimeout(timer);
            controller.abort();
        };
    }, [
        api,
        workspace.id,
        grantKey,
        project?.id,
        query,
        filter,
        offset,
        refresh,
    ]);
    useLayoutEffect(() => {
        const target = focus.current;
        if (!target) return;
        focus.current = null;
        if (target === "input") input.current?.focus();
        if (target === "title") {
            if (body.current) body.current.scrollTop = 0;
            title.current?.focus({ preventScroll: true });
            document
                .getElementById("rd-" + current)
                ?.scrollIntoView({ block: "nearest" });
        }
        if (target === "search") search.current?.focus();
        if (target === "queue")
            document
                .getElementById("rd-" + (cursor || current))
                ?.focus({ preventScroll: true });
    });
    function open(next: ReviewRow) {
        setCurrent(qid(next));
        setCursor("");
        setPane("source");
        focus.current = "title";
        setNotice("");
    }
    function move(direction: number) {
        const next = rows[index + direction];
        if (next) open(next);
        else if (direction === 1 && offset + rows.length < (page?.total ?? 0)) {
            setOffset(offset + pageSize);
            setPane("source");
            setCurrent("");
        }
    }
    function back() {
        if (pane === "process") {
            setPane("source");
            focus.current = "title";
        } else {
            setPane("queue");
            setCollapsed(false);
            focus.current = "queue";
        }
    }
    function edit(mode: ReviewAction) {
        setSelected((old) => ({ ...old, [current]: mode }));
        setPane("process");
        focus.current = "input";
    }
    function update(value: string) {
        const next = {
            row: draft?.row ?? row,
            entry: {
                basis: draft?.entry.basis ?? row.basis,
                action,
                operationId: uuid(),
                body: value,
            },
        };
        setDrafts((old) => {
            const saved = { ...old };
            if (value) saved[key] = next;
            else delete saved[key];
            return saved;
        });
        if (staged[current]?.entry.action === action) unstage(current);
    }
    function unstage(id: string) {
        setStaged((old) => {
            const next = { ...old };
            delete next[id];
            return next;
        });
    }
    async function submit(group: Draft[], advance: boolean) {
        if (!group.length || busy || composing.current) return;
        setBusy(true);
        setNotice("");
        setError("");
        try {
            const { results } = await api.post(
                "/reviews/batch",
                { entries: group.map((d) => d.entry) },
                reviewResults,
            );
            const received = results.map((result, i) => ({
                draft: group[i],
                result,
                unknown: !!missed && !result.ok && result.code === "NOT_FOUND",
            }));
            setMissed(undefined);
            const removed = received.filter(
                ({ result }) => !result.ok && result.code === "NOT_FOUND",
            );
            // A retry may only cover the still visible subset of a batch. A
            // denial cannot tell us whether an earlier request committed.
            const retried = new Set(results.map((r) => r.operationId));
            setRestricted((old) =>
                old.filter(
                    (r) =>
                        (missed || r.status === "结果未知") &&
                        !retried.has(r.operationId),
                ),
            );
            setOutcomes(received);
            const saved = { ...drafts },
                remaining = { ...staged };
            if (removed.length) {
                setUnavailable((old) => {
                    const next = new Set(old);
                    for (const { draft: d } of removed)
                        next.add(d.row.basis.itemId);
                    return next;
                });
                setPage(undefined);
            }
            for (const { draft: d, result } of received) {
                if (!result.ok) continue;
                const id = qid(d.row),
                    k = keyOf(d.row, d.entry.action);
                if (saved[k]?.entry.operationId === d.entry.operationId)
                    delete saved[k];
                if (remaining[id]?.entry.operationId === d.entry.operationId)
                    delete remaining[id];
            }
            setDrafts(saved);
            setStaged(remaining);
            if (advance && results[0].ok) {
                const next = rows[index + 1];
                request.current = {
                    target: next ? qid(next) : "",
                    advance: true,
                    previous: current,
                    position: offset + index,
                };
                setCursor("");
                setPane("source");
                setNotice("已保存");
            } else if (group.length > 1 || dialog === "batch")
                setDialog("receipts");
            else
                setNotice(
                    results[0].ok
                        ? "已保存，查看回执了解详情"
                        : received[0].unknown
                          ? "结果未知 · 内容已不可用，请按操作编号核对"
                          : results[0].message,
                );
            reload();
        } catch (reason) {
            if (!(reason instanceof ApiError) || reason.status >= 500)
                setMissed(group);
            setError(message(reason));
            setDialog(undefined);
        } finally {
            setBusy(false);
        }
    }
    useEffect(() => {
        function shortcut(e: KeyboardEvent) {
            if (
                e.defaultPrevented ||
                e.isComposing ||
                e.keyCode === 229 ||
                composing.current ||
                e.altKey ||
                busy ||
                revoked ||
                dialog ||
                document.querySelector("dialog[open]")
            )
                return;
            const target = e.target;
            const letter = e.key.toLowerCase();
            if (e.ctrlKey || e.metaKey) {
                if (letter === "enter" && target === input.current) {
                    e.preventDefault();
                    if (canSubmit && !e.repeat) void submit([draft], true);
                } else if (
                    letter === "k" &&
                    !window.getSelection()?.toString()
                ) {
                    e.preventDefault();
                    setJump("");
                    setDialog("jump");
                }
                return;
            }
            if (
                target instanceof HTMLElement &&
                (target.isContentEditable ||
                    target.closest("input,textarea,select,[role=textbox]"))
            )
                return;
            if (window.getSelection()?.toString()) return;
            if (letter === "?") setDialog("help");
            else if (letter === "/") {
                setCollapsed(false);
                setPane("queue");
                focus.current = "search";
                e.preventDefault();
                search.current?.focus();
            } else if (
                letter === "[" &&
                window.matchMedia("(min-width:961px)").matches
            )
                setCollapsed((c) => !c);
            else if (letter === "escape" && pane !== "queue") back();
            else if (!row || loading) return;
            else if (letter === "j" || letter === "k") {
                const pos = cursor
                    ? rows.findIndex((r) => qid(r) === cursor)
                    : index;
                const next =
                    rows[
                        Math.max(
                            0,
                            Math.min(
                                rows.length - 1,
                                pos + (letter === "j" ? 1 : -1),
                            ),
                        )
                    ];
                setCollapsed(false);
                setPane("queue");
                setCursor(qid(next));
                focus.current = "queue";
                document
                    .getElementById("rd-" + qid(next))
                    ?.scrollIntoView({ block: "nearest" });
            } else if (
                letter === "enter" &&
                cursor &&
                target instanceof HTMLElement &&
                target.id === "rd-" + cursor
            ) {
                const next = rows.find((r) => qid(r) === cursor);
                if (next) open(next);
            } else if (letter === "p" || letter === "n")
                move(letter === "p" ? -1 : 1);
            else if (letter === "c" || letter === "r")
                edit(letter === "r" ? "comment" : choices[0]);
            else return;
            e.preventDefault();
        }
        window.addEventListener("keydown", shortcut);
        return () => window.removeEventListener("keydown", shortcut);
    });
    if (revoked)
        return <Notice>内容已不可用，请返回工作台重新核对访问权限。</Notice>;
    return (
        <div
            className="review-desk"
            data-pane={pane}
            data-collapsed={collapsed}
            onCompositionStart={() => {
                composing.current = true;
            }}
            onCompositionEnd={() => {
                composing.current = false;
            }}
        >
            <div className="rd-bar row between wrap">
                <div className="row">
                    <strong>连续复核</strong>
                    <span className="meta">
                        {project?.name ?? workspace.name}
                    </span>
                </div>
                <div className="row wrap">
                    {(outcomes.length > 0 || restricted.length > 0) && (
                        <button
                            className="quiet"
                            onClick={() => setDialog("receipts")}
                        >
                            查看回执 {outcomes.length + restricted.length}
                        </button>
                    )}
                    <button
                        className="quiet"
                        onClick={() => setDialog("batch")}
                    >
                        批量操作 {batch.length || ""}
                    </button>
                    <button
                        className="icon"
                        aria-label="刷新复核队列"
                        disabled={busy || loading}
                        onClick={() => {
                            setLoading(true);
                            void refreshSession().then(reload, (reason) => {
                                setLoading(false);
                                setError(message(reason));
                            });
                        }}
                    >
                        <RefreshCw />
                    </button>
                    <button
                        className="icon"
                        aria-label="快捷键帮助"
                        onClick={() => setDialog("help")}
                    >
                        ?
                    </button>
                </div>
            </div>
            {(notice || error || missed) && (
                <div className="rd-note" role="status">
                    {notice} {error}{" "}
                    {missed && (
                        <button
                            disabled={busy}
                            onClick={() => void submit(missed, false)}
                        >
                            结果未知，按原操作重试
                        </button>
                    )}
                </div>
            )}
            <div className="rd-grid" inert={busy}>
                <aside className="rd-queue" aria-label="复核队列">
                    <div className="rd-tabs">
                        {(Object.keys(filters) as ReviewFilter[]).map((f) => (
                            <button
                                key={f}
                                aria-pressed={filter === f}
                                onClick={() => {
                                    setFilter(f);
                                    reset();
                                }}
                            >
                                {filters[f]}
                            </button>
                        ))}
                    </div>
                    <label className="rd-search">
                        <Search />
                        <input
                            ref={search}
                            aria-label="搜索复核队列"
                            type="search"
                            maxLength={200}
                            value={query}
                            placeholder="搜索编号、正文或成员  /"
                            onChange={(e) => {
                                setQuery(e.target.value);
                                reset();
                            }}
                        />
                    </label>
                    <div className="rd-list" ref={list} aria-busy={loading}>
                        {!rows.length && (
                            <p className="meta">
                                {loading
                                    ? "正在读取…"
                                    : error
                                      ? "暂时无法读取"
                                      : "此筛选下没有问题"}
                            </p>
                        )}
                        {rows.map((r, i) => (
                            <button
                                type="button"
                                id={"rd-" + qid(r)}
                                key={qid(r)}
                                aria-current={qid(r) === current}
                                data-cursor={qid(r) === cursor}
                                onClick={() => open(r)}
                            >
                                <span className="row between meta">
                                    <span>
                                        {externalLabel(r.externalId) ??
                                            "#" + (offset + i + 1)}{" "}
                                        {r.blocking && <b>阻塞</b>}
                                    </span>
                                    <span>
                                        {staged[qid(r)]
                                            ? "已入批次"
                                            : Object.keys(drafts).some((k) =>
                                                    k.startsWith(qid(r)),
                                                )
                                              ? "草稿 · "
                                              : ""}
                                        {reviewReasons(r)[0]}
                                    </span>
                                </span>
                                <strong>{r.title}</strong>
                                <span className="meta">{r.question}</span>
                            </button>
                        ))}
                    </div>
                    <footer className="row between meta">
                        <span>
                            共 {page?.total ?? 0} 条
                            {rows.length > 0 &&
                                ` · ${offset + 1}–${offset + rows.length}`}
                        </span>
                        <div className="row">
                            <button
                                className="icon"
                                aria-label="上一页"
                                disabled={offset === 0 || loading}
                                onClick={() => setOffset(offset - pageSize)}
                            >
                                <ChevronLeft />
                            </button>
                            <button
                                className="icon"
                                aria-label="下一页"
                                disabled={
                                    loading ||
                                    offset + rows.length >= (page?.total ?? 0)
                                }
                                onClick={() => setOffset(offset + pageSize)}
                            >
                                <ChevronRight />
                            </button>
                        </div>
                    </footer>
                </aside>
                <div className="rd-detail">
                    <div className="rd-nav row between">
                        <button
                            className="rd-desktop icon"
                            aria-label="收放队列"
                            onClick={() => setCollapsed(!collapsed)}
                        >
                            <PanelLeft />
                        </button>
                        <button className="rd-mobile" onClick={back}>
                            <ArrowLeft />
                            {pane === "process" ? "返回原文" : "返回列表"}
                        </button>
                        {row && (
                            <div className="row">
                                <button
                                    disabled={!index || loading}
                                    onClick={() => move(-1)}
                                >
                                    上一条
                                </button>
                                <span className="meta">
                                    {offset + index + 1} / {page?.total}
                                </span>
                                <button
                                    disabled={
                                        loading ||
                                        offset + index + 1 >= (page?.total ?? 0)
                                    }
                                    onClick={() => move(1)}
                                >
                                    下一条
                                </button>
                            </div>
                        )}
                    </div>
                    {row ? (
                        <div className="rd-panels" ref={body}>
                            <article key={current}>
                                <div className="row wrap meta">
                                    {externalLabel(row.externalId)}{" "}
                                    {row.blocking && <b>阻塞</b>}
                                    {reviewReasons(row).join(" · ")}
                                </div>
                                <h1 ref={title} tabIndex={-1}>
                                    {row.title}
                                </h1>
                                <p className="meta">
                                    答复人 {name(row.respondentId)} · 决策人{" "}
                                    {name(row.ownerId)} · 事项 v
                                    {row.basis.revision}
                                </p>
                                <div className="rd-mobile row wrap">
                                    <button onClick={() => edit(action)}>
                                        处理问题
                                    </button>
                                    <button
                                        onClick={() =>
                                            document
                                                .getElementById("review-source")
                                                ?.focus()
                                        }
                                    >
                                        原文对照
                                    </button>
                                </div>
                                <Source
                                    key={row.basis.revision + row.basis.digest}
                                    row={row}
                                    name={name}
                                    onRevoked={removeItem}
                                />
                            </article>
                            <aside className="rd-process" aria-label="处理问题">
                                <div className="rd-mobile">
                                    <strong>{row.title}</strong>
                                    <p>{row.question}</p>
                                </div>
                                <label>
                                    处理方式
                                    <select
                                        value={action}
                                        onChange={(e) =>
                                            edit(e.target.value as ReviewAction)
                                        }
                                    >
                                        {choices.map((a) => (
                                            <option key={a} value={a}>
                                                {actions[a]}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                                <label>
                                    {actions[action]}
                                    <textarea
                                        key={key}
                                        ref={input}
                                        value={draft?.entry.body ?? ""}
                                        maxLength={100000}
                                        onChange={(e) => update(e.target.value)}
                                        placeholder={
                                            action === "answer"
                                                ? "填写答复与依据"
                                                : action === "decide"
                                                  ? "明确正式结论和依据"
                                                  : action === "comment"
                                                    ? "填写事项评论，不改变决定"
                                                    : "写明依据与仍需追问的内容"
                                        }
                                    />
                                </label>
                                <p className="meta">
                                    记录只追加。
                                    {action === "decide"
                                        ? "新决定将替代旧决定，不代表验收通过。"
                                        : action === "maintain"
                                          ? "保留原决定，不代替落地证据。"
                                          : "答复与评论不会自动变成决定。"}
                                </p>
                                {stale && (
                                    <>
                                        <Notice>
                                            复核依据已变化，草稿已保留。
                                        </Notice>
                                        <div className="rd-comparison">
                                            <div>
                                                <strong>草稿依据</strong>
                                                {compare(draft.row)}
                                            </div>
                                            <div>
                                                <strong>当前依据</strong>
                                                {compare(row)}
                                            </div>
                                        </div>
                                        <button
                                            disabled={row.staleSource}
                                            onClick={() => {
                                                setDrafts((old) => ({
                                                    ...old,
                                                    [key]: {
                                                        row,
                                                        entry: {
                                                            ...draft.entry,
                                                            basis: row.basis,
                                                            operationId: uuid(),
                                                        },
                                                    },
                                                }));
                                                unstage(current);
                                            }}
                                        >
                                            已核对差异，沿用草稿
                                        </button>
                                    </>
                                )}
                                <button
                                    className="primary"
                                    disabled={!canSubmit}
                                    onClick={() => void submit([draft], true)}
                                >
                                    提交并继续 <kbd>Ctrl ↵</kbd>
                                </button>
                                <div className="row wrap">
                                    <button
                                        disabled={!canSubmit}
                                        onClick={() =>
                                            void submit([draft], false)
                                        }
                                    >
                                        仅提交
                                    </button>
                                    <button
                                        disabled={
                                            !canSubmit ||
                                            (!staged[current] &&
                                                batch.length >= 100)
                                        }
                                        onClick={() =>
                                            setStaged((old) => ({
                                                ...old,
                                                [current]: draft,
                                            }))
                                        }
                                    >
                                        {staged[current]
                                            ? "更新批次"
                                            : "加入批次"}
                                    </button>
                                </div>
                                {staged[current] && (
                                    <p className="meta">
                                        已加入批次：
                                        {actions[staged[current].entry.action]}
                                    </p>
                                )}
                                {row.staleSource && (
                                    <Notice>请先在事项中重新定位原文。</Notice>
                                )}
                            </aside>
                        </div>
                    ) : (
                        <p className="rd-empty muted">
                            {loading
                                ? "正在读取…"
                                : "没有可复核的问题，请切换筛选。"}
                        </p>
                    )}
                </div>
            </div>
            {dialog && (
                <Dialog
                    title={
                        {
                            help: "快捷键",
                            jump: "快速跳转",
                            batch: "批量复核",
                            receipts: "逐项回执",
                        }[dialog]
                    }
                    onClose={() => {
                        if (!busy) setDialog(undefined);
                    }}
                >
                    {dialog === "receipts" &&
                        restricted.map(({ operationId, status }) => (
                            <Notice key={operationId}>
                                {status} · 内容已不可用。操作编号 {operationId}
                            </Notice>
                        ))}
                    {dialog === "help" && (
                        <div className="stack">
                            <p>/ 搜索 · J / K 移动光标 · Enter 打开</p>
                            <p>P / N 前后条 · [ 收放队列 · Esc 返回</p>
                            <p>C 处理 · R 评论 · Ctrl / ⌘ + Enter 提交并继续</p>
                            <p>Ctrl / ⌘ + K 快速跳转 · ? 帮助</p>
                        </div>
                    )}
                    {dialog === "jump" && (
                        <div className="stack">
                            <input
                                aria-label="在本页快速跳转"
                                value={jump}
                                onChange={(e) => setJump(e.target.value)}
                            />
                            {rows
                                .filter((r) =>
                                    [r.externalId, r.title, r.question]
                                        .join(" ")
                                        .toLowerCase()
                                        .includes(jump.toLowerCase()),
                                )
                                .map((r) => (
                                    <button
                                        key={qid(r)}
                                        onClick={() => {
                                            setDialog(undefined);
                                            open(r);
                                        }}
                                    >
                                        {externalLabel(r.externalId)} {r.title}
                                    </button>
                                ))}
                        </div>
                    )}
                    {dialog === "batch" && (
                        <div className="stack" inert={busy}>
                            <p>
                                逐条填写并加入批次。每条独立提交，失败的条目不会影响其他回执。
                            </p>
                            {batch.map((d) => (
                                <section className="stack" key={qid(d.row)}>
                                    <strong>
                                        {d.row.title} ·{" "}
                                        {actions[d.entry.action]}
                                    </strong>
                                    <p>{d.row.question}</p>
                                    <p className="meta">
                                        {reviewReasons(d.row).join(" · ")}
                                    </p>
                                    <p>{d.entry.body}</p>
                                    <button onClick={() => unstage(qid(d.row))}>
                                        移出批次
                                    </button>
                                </section>
                            ))}
                            <button
                                className="primary"
                                disabled={!batch.length || !!missed}
                                onClick={() => void submit(batch, false)}
                            >
                                提交批次（{batch.length}）
                            </button>
                        </div>
                    )}
                    {dialog === "receipts" && (
                        <div className="stack">
                            {outcomes.map(({ draft: d, result }) => (
                                <section key={result.operationId}>
                                    <strong>
                                        {d.row.title} ·{" "}
                                        {actions[d.entry.action]}
                                    </strong>
                                    <p>{d.row.question}</p>
                                    <p className="meta">
                                        提交前：
                                        {reviewReasons(d.row).join(" · ")}
                                    </p>
                                    {result.ok ? (
                                        <p>
                                            成功 · 事项 v
                                            {result.receipt.revision}
                                        </p>
                                    ) : (
                                        <Notice>失败 · {result.message}</Notice>
                                    )}
                                    <p className="meta">
                                        操作编号 {result.operationId}
                                    </p>
                                </section>
                            ))}
                        </div>
                    )}
                </Dialog>
            )}
        </div>
    );
}

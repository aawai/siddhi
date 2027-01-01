import { lazy, Suspense, useState } from "react";
import { Link } from "@tanstack/react-router";
import { Inbox } from "lucide-react";
import { success, type Workspace } from "../../../shared/identity.ts";
import { views, inboxView, type InboxView } from "../../../shared/inbox.ts";
import { message } from "../api.ts";
import { useLogin } from "../identity/session.tsx";
import { when } from "../resource.tsx";
import { Dialog, Notice } from "../ui.tsx";
import { useInbox } from "./live.ts";
import { visitProblems } from "./visits.ts";
import "./panel.css";
const Signals = lazy(() => import("../signals/panel.tsx"));

export function InboxPanel({ workspace }: { workspace: Workspace }) {
    const { session } = useLogin();
    return (
        <Mailbox
            key={`${session.epoch}:${session.user.id}:${workspace.id}`}
            workspaceId={workspace.id}
        />
    );
}

function Mailbox({ workspaceId }: { workspaceId: string }) {
    const path = `/workspaces/${workspaceId}/inbox`;
    const { api } = useLogin();
    const [signals, setSignals] = useState(false);
    const [open, setOpen] = useState(false);
    const [view, setView] = useState<InboxView>("notifications");
    const [page, setPage] = useState(0);
    const [saving, setSaving] = useState(false);
    const [problem, setProblem] = useState("");
    const { data, error, reload } = useInbox(path, view, page);
    const delivery = data?.delivery;
    const failed = delivery?.failedAt;
    const delayed = delivery && delivery.lagMs >= 2000;
    function show(next: InboxView, index: number) {
        setProblem("");
        setView(next);
        setPage(index);
        reload();
    }
    async function mark(seq: string) {
        setSaving(true);
        setProblem("");
        try {
            await api.post(path + "/read", { seq }, success);
        } catch (cause) {
            setProblem(message(cause));
        } finally {
            setSaving(false);
            reload();
        }
    }
    return (
        <>
            <button
                type="button"
                className="rail-link"
                aria-label="收件箱"
                aria-haspopup="dialog"
                onClick={() => {
                    setOpen(true);
                    setSignals(false);
                    show(view, page);
                }}
            >
                <Inbox />
                收件箱
                {data && data.unread > 0 && (
                    <span
                        className="mail-count"
                        aria-label={`${data.unread} 条未读`}
                    >
                        {data.unread}
                    </span>
                )}
                {(failed || delayed || error) && (
                    <span className="mail-warning">
                        {failed ? "投递失败" : delayed ? "延迟" : "未连接"}
                    </span>
                )}
            </button>
            {open && (
                <Dialog title="收件箱" onClose={() => setOpen(false)}>
                    <button
                        type="button"
                        aria-expanded={signals}
                        onClick={() => setSignals(!signals)}
                    >
                        {signals ? "返回收件箱" : "项目风险与通知"}
                    </button>
                    {signals ? (
                        <Suspense
                            fallback={<p role="status">正在打开风险视图…</p>}
                        >
                            {error ? (
                                <>
                                    <Notice>{error}</Notice>
                                    <button type="button" onClick={reload}>
                                        重新连接
                                    </button>
                                </>
                            ) : (
                                <Signals
                                    workspaceId={workspaceId}
                                    stamp={data?.stamp}
                                    close={() => setOpen(false)}
                                />
                            )}
                        </Suspense>
                    ) : (
                        <>
                            <div className="mail-toolbar">
                                <select
                                    aria-label="收件箱视图"
                                    value={view}
                                    onChange={(e) =>
                                        show(inboxView.parse(e.target.value), 0)
                                    }
                                >
                                    {inboxView.options.map((key) => (
                                        <option key={key} value={key}>
                                            {views[key]}
                                        </option>
                                    ))}
                                </select>
                                <span role="status" className="meta">
                                    {data
                                        ? `${data.unread} 条未读`
                                        : error
                                          ? "未连接"
                                          : "更新中…"}
                                </span>
                                <button type="button" onClick={reload}>
                                    刷新
                                </button>
                            </div>
                            {(problem || error) && (
                                <Notice>{problem || error}</Notice>
                            )}
                            {view === "recent" &&
                                visitProblems.get(api) === workspaceId && (
                                    <Notice>
                                        最近一次访问未能记录，请检查网络或访问权限。
                                    </Notice>
                                )}
                            {failed && (
                                <Notice>
                                    通知投递失败，正在自动重试。请联系管理员检查数据库。
                                </Notice>
                            )}
                            {delayed && (
                                <Notice>通知积压，请检查投递状态。</Notice>
                            )}
                            {data && (
                                <>
                                    {data.entries.length === 0 && (
                                        <p className="meta">
                                            {page
                                                ? "本页已没有记录，请返回上一页。"
                                                : `暂无${views[view]}。`}
                                        </p>
                                    )}
                                    <ul className="mail-list">
                                        {data.entries.map((row) => (
                                            <li
                                                key={
                                                    row.seq ??
                                                    `${row.kind}:${row.id}:${row.hash}`
                                                }
                                            >
                                                <Link
                                                    to={
                                                        row.kind === "item"
                                                            ? "/items/$id"
                                                            : "/documents/$id"
                                                    }
                                                    params={{ id: row.id }}
                                                    search={{
                                                        queue: "workspace",
                                                    }}
                                                    hash={row.hash ?? ""}
                                                    onClick={() =>
                                                        setOpen(false)
                                                    }
                                                >
                                                    <span className="meta">
                                                        {row.unread && (
                                                            <strong>
                                                                未读 ·{" "}
                                                            </strong>
                                                        )}
                                                        {row.label} ·{" "}
                                                        {when(row.at)}
                                                    </span>
                                                    <span>{row.title}</span>
                                                </Link>
                                                {row.unread && row.seq && (
                                                    <button
                                                        type="button"
                                                        disabled={saving}
                                                        onClick={() =>
                                                            void mark(row.seq!)
                                                        }
                                                    >
                                                        标为已读
                                                    </button>
                                                )}
                                            </li>
                                        ))}
                                    </ul>
                                    {(page > 0 || data.hasMore) && (
                                        <div className="row between">
                                            <button
                                                type="button"
                                                disabled={page === 0}
                                                onClick={() =>
                                                    show(view, page - 1)
                                                }
                                            >
                                                上一页
                                            </button>
                                            第 {page + 1} 页
                                            <button
                                                type="button"
                                                disabled={!data.hasMore}
                                                onClick={() =>
                                                    show(view, page + 1)
                                                }
                                            >
                                                下一页
                                            </button>
                                        </div>
                                    )}
                                    {delivery && (
                                        <details className="mail-delivery">
                                            <summary>通知投递状态</summary>
                                            <p>
                                                可见范围内待投递{" "}
                                                {delivery.pending} 条，最久等待{" "}
                                                {Math.ceil(
                                                    delivery.lagMs / 1000,
                                                )}{" "}
                                                秒。
                                            </p>
                                            {failed && (
                                                <p>
                                                    本次故障开始于{" "}
                                                    {when(failed)}
                                                    ，成功后自动解除告警。
                                                </p>
                                            )}
                                        </details>
                                    )}
                                </>
                            )}
                        </>
                    )}
                </Dialog>
            )}
        </>
    );
}

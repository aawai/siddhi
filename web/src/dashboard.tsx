import {
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
    type KeyboardEvent,
} from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import {
    ChevronRight,
    FileText,
    Files,
    Inbox,
    ListChecks,
    LockKeyhole,
    PenLine,
    Plus,
} from "lucide-react";
import { itemSummary, type ItemSummary } from "../../shared/items.ts";
import {
    documentSummary,
    type DocumentSummary,
} from "../../shared/documents.ts";
import { message, type ApiClient } from "./api.ts";
import { SpaceShell } from "./identity/workspace.tsx";
import { useLogin } from "./identity/session.tsx";
import { Dialog, Form, Notice } from "./ui.tsx";
import { when, type Place, participants } from "./resource.tsx";
import { useOperation } from "./operations.ts";
import { Status } from "./items/status.tsx";
import "./dashboard.css";

// Only view position lives here. A new account or restore epoch gets a new
// client and can never inherit a row or filter from the previous session.
type Position = { status: string; focus?: string };
const positions = new WeakMap<ApiClient, Map<string, Position>>();
function remember(api: ApiClient, key: string, position: Position) {
    let entries = positions.get(api);
    if (!entries) {
        entries = new Map();
        positions.set(api, entries);
    }
    entries.set(key, position);
}
function move(event: KeyboardEvent<HTMLElement>) {
    if (
        !(event.target instanceof HTMLAnchorElement) ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
    )
        return;
    const offset =
        event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!offset) return;
    const rows = Array.from(
        event.currentTarget.querySelectorAll<HTMLAnchorElement>(".record"),
    );
    const next = rows[rows.indexOf(event.target) + offset];
    if (next) {
        event.preventDefault();
        next.focus();
    }
}
function Recent({ workspace, project }: Place) {
    const { api } = useLogin();
    const key = project?.id ?? workspace.id;
    const [status, setStatus] = useState(
        () => positions.get(api)?.get(key)?.status ?? "all",
    );
    const [list, setList] = useState<{
        items: ItemSummary[];
        docs: DocumentSummary[];
    }>();
    const [error, setError] = useState("");
    const [request, setRequest] = useState(0);
    const base = "/workspaces/" + workspace.id;
    const filter = useRef<HTMLSelectElement>(null);
    useLayoutEffect(() => {
        if (!list) return;
        const position = positions.get(api)?.get(key);
        if (position?.focus) {
            const row = document.getElementById(position.focus);
            (row ?? filter.current)?.focus();
            delete position.focus;
        }
    }, [api, key, list]);
    useEffect(() => {
        const ctrl = new AbortController();
        const signal = AbortSignal.any([
            ctrl.signal,
            AbortSignal.timeout(15000),
        ]);
        void Promise.all([
            api.get(base + "/items", itemSummary.array(), signal),
            api.get(base + "/documents", documentSummary.array(), signal),
        ]).then(
            ([items, docs]) => {
                if (!ctrl.signal.aborted) {
                    setList({ items, docs });
                    setError("");
                }
            },
            (reason) => {
                if (!ctrl.signal.aborted) setError(message(reason));
            },
        );
        return () => ctrl.abort();
    }, [api, base, workspace, request]);
    if (error)
        return (
            <div className="stack">
                <Notice>{error}</Notice>
                <button type="button" onClick={() => setRequest((n) => n + 1)}>
                    重新读取工作台
                </button>
            </div>
        );
    if (!list) return <p role="status">正在读取…</p>;
    const matches = (entry: ItemSummary | DocumentSummary) =>
        !project || entry.projectId === project.id;
    const items = list.items.filter(
            (entry) =>
                matches(entry) && (status === "all" || entry.status === status),
        ),
        docs = list.docs.filter(matches);
    const labels = new Map(workspace.projects.map((p) => [p.id, p.name]));
    function info(entry: ItemSummary | DocumentSummary) {
        return (
            <span className="meta row wrap">
                {entry.private && <LockKeyhole aria-label="仅自己可见" />}
                {!project && entry.projectId && (
                    <span>{labels.get(entry.projectId)}</span>
                )}
                <time dateTime={entry.updatedAt}>{when(entry.updatedAt)}</time>
            </span>
        );
    }
    function origin(entry: ItemSummary | DocumentSummary) {
        return !project && entry.projectId
            ? { queue: "workspace" as const }
            : {};
    }
    function position(entry: ItemSummary | DocumentSummary) {
        const id = "record-" + entry.id;
        return { id, onClick: () => remember(api, key, { status, focus: id }) };
    }
    return (
        <div className="collections" onKeyDown={move}>
            <section aria-labelledby="item-list">
                <div className="collection-title row between">
                    <h2 className="row" id="item-list">
                        <ListChecks />
                        事项
                    </h2>
                    <select
                        aria-label="筛选事项"
                        ref={filter}
                        value={status}
                        onChange={(e) => {
                            setStatus(e.target.value);
                            remember(api, key, { status: e.target.value });
                        }}
                    >
                        <option value="all">全部状态</option>
                        <option value="pending">待处理</option>
                        <option value="working">进行中</option>
                        <option value="review">待验收</option>
                        <option value="done">已完成</option>
                        <option value="cancelled">已取消</option>
                    </select>
                </div>
                {items.length === 0 ? (
                    <div className="empty">
                        <Inbox />
                        <p>
                            {status === "all"
                                ? "还没有事项。写下一句话就能开始。"
                                : "没有这个状态的事项。"}
                        </p>
                    </div>
                ) : (
                    items.map((entry) => (
                        <Link
                            {...position(entry)}
                            className="record"
                            key={entry.id}
                            to="/items/$id"
                            params={{ id: entry.id }}
                            search={origin(entry)}
                        >
                            <span>
                                {entry.title}
                                {info(entry)}
                            </span>
                            <Status value={entry.status} />
                        </Link>
                    ))
                )}
            </section>
            <section aria-labelledby="document-list">
                <div className="collection-title row between">
                    <h2 className="row" id="document-list">
                        <Files />
                        文档
                    </h2>
                    <span className="meta">最近更新</span>
                </div>
                {docs.length === 0 ? (
                    <div className="empty">
                        <FileText />
                        <p>保存文档后，可从原文选区提问。</p>
                    </div>
                ) : (
                    docs.map((entry) => (
                        <Link
                            {...position(entry)}
                            key={entry.id}
                            className="record"
                            to="/documents/$id"
                            params={{ id: entry.id }}
                            search={origin(entry)}
                        >
                            <span className="row">
                                <FileText />
                                <span>
                                    {entry.title}
                                    {info(entry)}
                                </span>
                            </span>
                            <span className="meta">修订 {entry.revision}</span>
                        </Link>
                    ))
                )}
            </section>
        </div>
    );
}
function QuickCreate({
    workspace,
    project,
    close,
}: Place & { close: () => void }) {
    const navigate = useNavigate();
    const create = useOperation(workspace.id);
    return (
        <Dialog title="记一件事" onClose={close}>
            <Form
                submit="创建事项"
                onSubmit={async (data) => {
                    const { id } = await create("/items", "item.create", {
                        workspaceId: workspace.id,
                        projectId: project?.id ?? null,
                        private: data.has("private"),
                        title: data.get("title"),
                        description: data.get("description") ?? "",
                    });
                    await navigate({ to: "/items/$id", params: { id } });
                }}
            >
                <label>
                    事项标题
                    <input
                        name="title"
                        required
                        maxLength={300}
                        pattern=".*\S.*"
                        placeholder="例如：修正文档里的错字"
                    />
                </label>
                <details className="extra">
                    <summary>补充说明</summary>
                    <label>
                        事项说明
                        <textarea
                            name="description"
                            rows={3}
                            maxLength={100000}
                        />
                    </label>
                </details>
                {!workspace.personal && (
                    <label className="check">
                        <input type="checkbox" name="private" />
                        仅自己可见
                    </label>
                )}
            </Form>
        </Dialog>
    );
}
export function Overview({ workspace, project }: Place) {
    const { session } = useLogin();
    const members = participants(
        { workspace, project },
        false,
        session.user.id,
    );
    const [creating, setCreating] = useState(false);
    const key = project?.id ?? workspace.id;
    return (
        <SpaceShell workspace={workspace} project={project}>
            <div className="row between wrap overview-title">
                <div>
                    <h1>{project?.name ?? "工作台"}</h1>
                    <p className="muted">
                        {project
                            ? project.private
                                ? "仅授权成员可见"
                                : "空间成员共享"
                            : workspace.personal
                              ? "个人空间仅你可见。"
                              : "团队成员共享此空间，私有项目需单独授权。"}
                    </p>
                </div>
                <div className="row wrap">
                    <button
                        type="button"
                        className="primary"
                        onClick={() => setCreating(true)}
                    >
                        <Plus />
                        记一件事
                    </button>
                    <Link
                        className="button"
                        to="/spaces/$spaceId/write"
                        params={{ spaceId: workspace.id }}
                        search={project ? { projectId: project.id } : {}}
                    >
                        <PenLine />
                        写文档
                    </Link>
                </div>
            </div>
            {creating && (
                <QuickCreate
                    key={key}
                    workspace={workspace}
                    project={project}
                    close={() => setCreating(false)}
                />
            )}
            <Recent key={key} workspace={workspace} project={project} />
            {!workspace.personal && (
                <section className="section members">
                    <h2>{project ? "项目成员" : "空间成员"}</h2>
                    <div className="row wrap">
                        {members.map((m) => (
                            <span key={m.id} className="row">
                                <span className="avatar">
                                    {Array.from(m.handle)[0]}
                                </span>
                                {m.handle}
                                {m.role === "owner" && (
                                    <span className="meta">所有者</span>
                                )}
                            </span>
                        ))}
                    </div>
                    <Link
                        className="subtle-link"
                        to="/spaces/$spaceId/settings"
                        params={{ spaceId: workspace.id }}
                    >
                        空间设置
                        <ChevronRight />
                    </Link>
                </section>
            )}
        </SpaceShell>
    );
}

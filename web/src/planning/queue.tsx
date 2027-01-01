import {
    useLayoutEffect,
    useRef,
    useState,
    type KeyboardEventHandler,
    type ReactNode,
} from "react";
import { Link } from "@tanstack/react-router";
import { Inbox, ListChecks, LockKeyhole } from "lucide-react";
import { itemStatus } from "../../../shared/items.ts";
import {
    milestoneList,
    queuePage,
    type Milestones,
    type QueueItem,
    type QueueQuery,
} from "../../../shared/planning.ts";
import type { ApiClient } from "../api.ts";
import { useLogin } from "../identity/session.tsx";
import { Status } from "../items/status.tsx";
import { when, type Place } from "../resource.tsx";
import { Dialog } from "../ui.tsx";
import { Batch, type PendingPlan } from "./batch.tsx";
import { priorities } from "./fields.tsx";
import { Filters, MilestoneMenu } from "./filters.tsx";
import { planningScope, ReadResult, useRead } from "./read.tsx";
import "./planning.css";

type Position = {
    query: QueueQuery;
    board: boolean;
    selected: Map<string, number>;
};
type SavedPosition = { state: Position; focus?: string };
// The authenticated client changes on account or installation changes. Never
// put private filter terms, selection or row content in shared browser storage.
const positions = new WeakMap<ApiClient, Map<string, SavedPosition>>();
const uncertain = new WeakMap<
    ApiClient,
    Map<string, Map<string, PendingPlan>>
>();
type Props = {
    place: Place;
    onMove: KeyboardEventHandler<HTMLElement>;
    documentsReady: boolean;
    renderDocuments: (
        position: (id: string) => { id: string; onClick: () => void },
    ) => ReactNode;
};
export function Queue(props: Props) {
    const { workspace, project } = props.place;
    const scope = planningScope(workspace) + ":" + (project?.id ?? "");
    return (
        <ScopedQueue
            key={project?.id ?? workspace.id}
            {...props}
            scope={scope}
        />
    );
}
function ScopedQueue({
    scope,
    place,
    onMove,
    documentsReady,
    renderDocuments,
}: Props & { scope: string }) {
    const { workspace, project } = place;
    const { api, session } = useLogin();
    const key = project?.id ?? workspace.id;
    // Recovery follows the user and workspace, not the current view or list of grants.
    const pending = uncertain.get(api)?.get(workspace.id);
    function rememberCommand(command: PendingPlan, keep: boolean) {
        let queues = uncertain.get(api);
        if (!queues) {
            queues = new Map();
            uncertain.set(api, queues);
        }
        let commands = queues.get(workspace.id);
        if (!commands) {
            commands = new Map();
            queues.set(workspace.id, commands);
        }
        if (keep) commands.set(command.body.operationId, command);
        else commands.delete(command.body.operationId);
        if (!commands.size) queues.delete(workspace.id);
    }
    const saved = positions.get(api)?.get(key);
    // Only this mount's incoming target can be restored. A late filter response
    // while navigating away must not consume the next mount's return target.
    const restore = useRef(saved?.focus);
    const [state, setState] = useState<Position>(
        () =>
            saved?.state ?? {
                query: {},
                board: false,
                selected: new Map(),
            },
    );
    const { query, board, selected } = state;
    const [menu, setMenu] = useState<"filters" | "milestones" | "retry">();
    const [batch, setBatch] = useState<{
        items: QueueItem[];
        milestones: Milestones;
    }>();
    const filter = useRef<HTMLSelectElement>(null);
    const base = "/workspaces/" + workspace.id;
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query))
        if (value) params.set(name, value);
    if (project) params.set("projectId", project.id);
    const page = useRead(base + "/queue?" + params, queuePage, scope);
    const milestones = useRead(base + "/milestones", milestoneList, scope);
    const projects = new Map(workspace.projects.map((p) => [p.id, p.name]));
    const members = new Map(workspace.members.map((m) => [m.id, m.handle]));
    const milestoneNames = new Map(
        milestones.value?.map((m) => [m.id, m.name]),
    );
    const current = Number(query.page ?? 1);
    const count = Object.entries(query).filter(
        ([name, v]) =>
            v &&
            name !== "status" &&
            name !== "page" &&
            !(name === "sort" && v === "updated"),
    ).length;
    function remember(next: Position, focus?: string) {
        restore.current = undefined;
        let entries = positions.get(api);
        if (!entries) {
            entries = new Map();
            positions.set(api, entries);
        }
        entries.set(key, { state: next, focus });
        setState(next);
    }
    function position(id: string) {
        const focus = "record-" + id;
        return { id: focus, onClick: () => remember(state, focus) };
    }
    useLayoutEffect(() => {
        const focus = restore.current;
        if (!focus) return;
        const row = document.getElementById(focus);
        if (!row && (!page.value || !documentsReady)) return;
        restore.current = undefined;
        if (saved?.focus === focus) delete saved.focus;
        (row ?? filter.current)?.focus();
    }, [saved, page.value, documentsReady]);
    function apply(next: QueueQuery) {
        remember({ board, query: next, selected: new Map() });
        setMenu(undefined);
    }
    function closeBatch(changed: boolean) {
        setBatch(undefined);
        setMenu(undefined);
        if (changed) {
            remember({ query, board, selected: new Map() });
            page.reload();
            milestones.reload();
        }
    }
    function renderItem(item: QueueItem) {
        const editable = item.ownerId === session.user.id;
        const content = (
            <span className="plan-entry">
                {item.title}
                <span className="meta row wrap">
                    {item.private && <LockKeyhole aria-label="仅自己可见" />}
                    {!project && item.projectId && (
                        <span>{projects.get(item.projectId)}</span>
                    )}
                    {item.blocked && <strong>受阻</strong>}
                    {item.following && <span>已关注</span>}
                    {item.priority > 0 && (
                        <strong>{priorities[item.priority]}</strong>
                    )}
                    {item.dueAt && <span>{item.dueAt} 截止</span>}
                    {item.tags.map((tag) => (
                        <span key={tag}>#{tag}</span>
                    ))}
                    {item.milestoneId && (
                        <span>{milestoneNames.get(item.milestoneId)}</span>
                    )}
                    {item.plannedRelease && (
                        <span>版本 {item.plannedRelease}</span>
                    )}
                    {!workspace.personal && (
                        <span>
                            负责 · {members.get(item.ownerId) ?? "已离开"}
                        </span>
                    )}
                    {item.assigneeId && item.assigneeId !== item.ownerId && (
                        <span>
                            执行 · {members.get(item.assigneeId) ?? "已离开"}
                        </span>
                    )}
                    <time dateTime={item.updatedAt}>
                        {when(item.updatedAt)}
                    </time>
                </span>
            </span>
        );
        return (
            <div className="plan-row" key={item.id}>
                {editable && (
                    <input
                        type="checkbox"
                        aria-label={"选择事项 " + item.title}
                        checked={selected.get(item.id) === item.revision}
                        onChange={(e) => {
                            const next = new Map(selected);
                            if (e.target.checked)
                                next.set(item.id, item.revision);
                            else next.delete(item.id);
                            remember({ ...state, selected: next });
                        }}
                    />
                )}
                {query.archived ? (
                    <div className="record">
                        {content}
                        {!board && <Status value={item.status} />}
                    </div>
                ) : (
                    <Link
                        {...position(item.id)}
                        className="record"
                        to="/items/$id"
                        params={{ id: item.id }}
                        search={
                            !project && item.projectId
                                ? { queue: "workspace" }
                                : {}
                        }
                    >
                        {content}
                        {!board && <Status value={item.status} />}
                    </Link>
                )}
            </div>
        );
    }
    const chosen =
        page.value?.items.filter(
            (i) =>
                selected.get(i.id) === i.revision &&
                i.ownerId === session.user.id,
        ) ?? [];
    return (
        <div
            className={"collections" + (board ? " board-view" : "")}
            onKeyDown={onMove}
        >
            <section aria-labelledby="item-list">
                <div className="collection-title row between wrap">
                    <h2 className="row" id="item-list">
                        <ListChecks />
                        {query.archived ? "已归档事项" : "事项"}
                    </h2>
                    <div className="row plan-switch">
                        <select
                            aria-label="事项视图"
                            value={board ? "board" : "list"}
                            onChange={(e) =>
                                remember({
                                    ...state,
                                    board: e.target.value === "board",
                                })
                            }
                        >
                            <option value="list">列表</option>
                            <option value="board">看板</option>
                        </select>
                        <select
                            aria-label="筛选事项"
                            ref={filter}
                            value={query.status ?? "all"}
                            onChange={(e) =>
                                apply({
                                    ...query,
                                    page: undefined,
                                    status: itemStatus.safeParse(e.target.value)
                                        .data,
                                })
                            }
                        >
                            <option value="all">全部状态</option>
                            <option value="pending">待处理</option>
                            <option value="working">进行中</option>
                            <option value="review">待验收</option>
                            <option value="done">已完成</option>
                            <option value="cancelled">已取消</option>
                        </select>
                    </div>
                </div>
                <div className="row wrap plan-tools">
                    <button
                        className="quiet"
                        type="button"
                        onClick={() => setMenu("filters")}
                    >
                        筛选与排序{count > 0 ? " · " + count : ""}
                    </button>
                    <button
                        className="quiet"
                        type="button"
                        onClick={() => setMenu("milestones")}
                    >
                        里程碑
                    </button>
                    {pending && pending.size > 0 && (
                        <button type="button" onClick={() => setMenu("retry")}>
                            待核对回执 · {pending.size}
                        </button>
                    )}
                    {chosen.length > 0 && (
                        <ReadResult load={milestones}>
                            {(values) => (
                                <button
                                    type="button"
                                    onClick={() =>
                                        setBatch({
                                            items: chosen,
                                            milestones: values,
                                        })
                                    }
                                >
                                    批量操作 · {chosen.length}
                                </button>
                            )}
                        </ReadResult>
                    )}
                </div>
                {query.archived && (
                    <p className="meta">
                        选择事项后可批量找回，原处理状态不变。
                    </p>
                )}
                <ReadResult load={page}>
                    {({ items, hasMore }) => (
                        <>
                            {!items.length ? (
                                <div className="empty">
                                    <Inbox />
                                    <p>
                                        {count || query.status || current > 1
                                            ? "没有符合条件的事项。"
                                            : "还没有事项。写下一句话就能开始。"}
                                    </p>
                                </div>
                            ) : board ? (
                                <div className="plan-board">
                                    {itemStatus.options
                                        .filter(
                                            (s) =>
                                                !query.status ||
                                                query.status === s,
                                        )
                                        .map((status) => {
                                            const lane = items.filter(
                                                (item) =>
                                                    item.status === status,
                                            );
                                            return (
                                                <div
                                                    className="plan-lane"
                                                    key={status}
                                                >
                                                    <h3 className="row between">
                                                        <Status
                                                            value={status}
                                                        />
                                                        <span className="meta">
                                                            {lane.length}
                                                        </span>
                                                    </h3>
                                                    {lane.map(renderItem)}
                                                </div>
                                            );
                                        })}
                                </div>
                            ) : (
                                items.map(renderItem)
                            )}
                            {(hasMore || current > 1) && (
                                <div className="row between plan-pages">
                                    <button
                                        type="button"
                                        disabled={current === 1}
                                        onClick={() =>
                                            apply({
                                                ...query,
                                                page: String(current - 1),
                                            })
                                        }
                                    >
                                        上一页
                                    </button>
                                    <span className="meta">
                                        第 {current} 页 · 本页 {items.length} 项
                                    </span>
                                    <button
                                        type="button"
                                        disabled={!hasMore}
                                        onClick={() =>
                                            apply({
                                                ...query,
                                                page: String(current + 1),
                                            })
                                        }
                                    >
                                        下一页
                                    </button>
                                </div>
                            )}
                        </>
                    )}
                </ReadResult>
                {batch && (
                    <Batch
                        items={batch.items}
                        milestones={batch.milestones}
                        projects={projects}
                        archived={Boolean(query.archived)}
                        remember={rememberCommand}
                        close={closeBatch}
                    />
                )}
                {menu === "retry" ? (
                    <Batch
                        items={[]}
                        archived={false}
                        milestones={[]}
                        projects={projects}
                        pending={Array.from(pending?.values() ?? [])}
                        remember={rememberCommand}
                        close={closeBatch}
                    />
                ) : (
                    menu && (
                        <ReadResult load={milestones}>
                            {(values) => {
                                const close = () => setMenu(undefined);
                                if (menu === "filters")
                                    return (
                                        <Dialog
                                            title="筛选与排序"
                                            onClose={close}
                                        >
                                            <Filters
                                                place={place}
                                                query={query}
                                                milestones={values}
                                                apply={apply}
                                            />
                                        </Dialog>
                                    );
                                return (
                                    <MilestoneMenu
                                        place={place}
                                        milestones={values}
                                        close={close}
                                        refresh={milestones.reload}
                                        show={(milestoneId) =>
                                            apply({ milestoneId })
                                        }
                                    />
                                );
                            }}
                        </ReadResult>
                    )
                )}
            </section>
            {renderDocuments(position)}
        </div>
    );
}

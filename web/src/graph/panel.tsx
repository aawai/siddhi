import { useEffect, useRef, useState } from "react";
import { Link, useRouterState } from "@tanstack/react-router";
import type { ZodType } from "zod";
import {
    comments,
    graph,
    targets,
    type Annotation,
    type Comment,
    type Graph,
    type GraphWrite,
} from "../../../shared/graph.ts";
import type { ItemDetail } from "../../../shared/items.ts";
import { ApiError, message } from "../api.ts";
import { useLogin } from "../identity/session.tsx";
import { useOperation } from "../operations.ts";
import { participants, when, type Place } from "../resource.tsx";
import { Dialog, Form, Notice } from "../ui.tsx";
import { Status } from "../items/status.tsx";
import "./panel.css";

type Props = { item: ItemDetail; place: Place; onChanged: () => Promise<void> };
const routes = {
    edge: "edges",
    unlink: "unlink",
    decompose: "decompose",
    alternative: "alternatives",
    choose: "choices",
    comment: "comments",
};
type Send = <K extends keyof GraphWrite>(
    name: K,
    data: Omit<GraphWrite[K], "revision" | "operationId">,
) => Promise<void>;
function useRead<T>(
    path: string,
    schema: ZodType<T>,
    revision: number,
    delay = 0,
) {
    const { api } = useLogin();
    const [state, set] = useState<{
        path: string;
        revision: number;
        value?: T;
        error?: string;
    }>();
    const [attempt, retry] = useState(0);
    useEffect(() => {
        const controller = new AbortController();
        const timer = setTimeout(() => {
            void api
                .get(
                    path,
                    schema,
                    AbortSignal.any([
                        controller.signal,
                        AbortSignal.timeout(15000),
                    ]),
                )
                .then(
                    (value) => {
                        if (!controller.signal.aborted)
                            set({ path, revision, value });
                    },
                    (error) => {
                        if (!controller.signal.aborted)
                            set({ path, revision, error: message(error) });
                    },
                );
        }, delay);
        return () => {
            clearTimeout(timer);
            controller.abort();
        };
    }, [api, path, revision, schema, delay, attempt]);
    const current =
        state?.path === path && state.revision === revision ? state : undefined;
    const feedback = current?.error ? (
        <Notice>
            {current.error}{" "}
            <button type="button" onClick={() => retry((n) => n + 1)}>
                重新读取
            </button>
        </Notice>
    ) : !current ? (
        <span className="meta" role="status">
            正在读取…
        </span>
    ) : null;
    return {
        value: current?.value,
        feedback,
        reload: () => retry((n) => n + 1),
    };
}
function usePanel({ item, place, onChanged }: Props) {
    const { session } = useLogin();
    const path = "/items/" + item.id;
    const post = useOperation(item.workspaceId);
    const names = new Map(place.workspace.members.map((m) => [m.id, m.handle]));
    const person = (id: string) => names.get(id) ?? "已离开成员";
    const members = participants(place, item.private, session.user.id);
    const send: Send = async (name, data) => {
        try {
            await post(path + "/" + routes[name], "item." + name, {
                ...data,
                revision: item.revision,
            });
        } catch (error) {
            if (error instanceof ApiError && error.status === 404)
                await onChanged();
            throw error;
        }
        await onChanged();
    };
    return {
        path,
        person,
        members,
        send,
        owner: item.ownerId === session.user.id,
    };
}
function TargetPicker({ path, item }: { path: string; item: ItemDetail }) {
    const [query, set] = useState("");
    const { value, feedback } = useRead(
        path + "/graph/targets?q=" + encodeURIComponent(query),
        targets,
        item.revision,
        180,
    );
    return (
        <>
            <label>
                查找事项
                <input
                    type="search"
                    maxLength={300}
                    placeholder="输入标题或完整编号"
                    onChange={(e) => set(e.target.value)}
                />
            </label>
            {feedback}
            <label>
                已有事项
                <select key={query} name="targetId" required defaultValue="">
                    <option value="" disabled>
                        {value?.length === 0
                            ? "没有匹配事项"
                            : "选择事项（最近 50 条）"}
                    </option>
                    {value?.map((t) => (
                        <option key={t.id} value={t.id}>
                            {t.title} · {t.id.slice(-6)}
                        </option>
                    ))}
                </select>
            </label>
            <label>
                关联方式
                <select name="relation" defaultValue="child">
                    <option value="child">纳为子项</option>
                    <option value="requires">设为前置依赖</option>
                </select>
            </label>
        </>
    );
}
function Relation({
    edge,
    person,
    remove,
}: {
    edge: Graph["edges"][number];
    person: (id: string) => string;
    remove?: () => void;
}) {
    const { incoming, relation, assigneeId, ownerId, required } = edge;
    const label = incoming
        ? relation === "child"
            ? "父项"
            : "依赖本项"
        : relation === "child"
          ? "子项"
          : "前置依赖";
    return (
        <div className="graph-line">
            <div className="row wrap">
                <span className="meta">
                    {label} · {required ? "必要" : "可选"}
                </span>
                <Link to="/items/$id" params={{ id: edge.id }}>
                    {edge.title}
                </Link>
                <Status value={edge.status} />
            </div>
            <div className="row wrap meta">
                <span>
                    负责人 {person(ownerId)} ·{" "}
                    {assigneeId ? "执行人 " + person(assigneeId) : "未指派"}
                </span>
                {!incoming && !edge.ready && required && (
                    <strong>
                        {edge.status === "done"
                            ? "依据或下游需复核"
                            : "阻塞本项送验"}
                    </strong>
                )}
                {remove && (
                    <button type="button" className="quiet" onClick={remove}>
                        解除关联
                    </button>
                )}
            </div>
        </div>
    );
}
function Options({
    value,
    person,
    select,
}: {
    value: Graph;
    person: (id: string) => string;
    select?: (id: string) => void;
}) {
    const current = value.choices[0];
    if (!value.alternatives.length) return null;
    return (
        <>
            <div className="graph-compare">
                {value.alternatives.map((a) => (
                    <div key={a.id} className="graph-line">
                        <strong>{a.title}</strong>
                        <div className="meta">
                            {person(a.authorId)} · {when(a.createdAt)}
                        </div>
                        <p className="prose-text">{a.body}</p>
                        {current?.alternativeId === a.id ? (
                            <div className="graph-reason">
                                <strong>
                                    已选定 · {person(current.deciderId)}
                                </strong>
                                <p className="prose-text">{current.reason}</p>
                            </div>
                        ) : (
                            select && (
                                <button
                                    type="button"
                                    onClick={() => select(a.id)}
                                >
                                    选定此方案
                                </button>
                            )
                        )}
                    </div>
                ))}
            </div>
            {current && (
                <details>
                    <summary>选定记录 · {value.choices.length}</summary>
                    {value.choices.map((c) => (
                        <div key={c.revision} className="graph-line">
                            <strong>
                                {
                                    value.alternatives.find(
                                        (a) => a.id === c.alternativeId,
                                    )?.title
                                }
                            </strong>
                            <div className="meta">
                                {person(c.deciderId)} · 修订 {c.revision} ·{" "}
                                {when(c.createdAt)}
                            </div>
                            <p className="prose-text">{c.reason}</p>
                        </div>
                    ))}
                </details>
            )}
        </>
    );
}
const headings = {
    edge: "关联已有事项",
    decompose: "分解并指派",
    alternative: "提出方案",
    choose: "选定方案",
    unlink: "解除关联",
};
export function GraphPanel(props: Props) {
    const { item } = props;
    const { path, person, members, send, owner } = usePanel(props);
    const { value, feedback, reload } = useRead(
        path + "/graph",
        graph,
        item.revision,
    );
    const [editing, set] = useState<{
        name: keyof typeof headings;
        id?: string;
    }>();
    const mutable = item.status === "working" || item.status === "pending";
    const manage = mutable && owner;
    const mode = editing?.name;
    async function submit(data: FormData) {
        if (!editing) return;
        const get = (name: string) => String(data.get(name));
        const required = data.has("required");
        switch (editing.name) {
            case "edge":
                await send("edge", {
                    required,
                    targetId: get("targetId"),
                    relation:
                        get("relation") === "child" ? "child" : "requires",
                });
                break;
            case "decompose":
                await send("decompose", {
                    required,
                    title: get("title"),
                    description: get("description"),
                    assigneeId: get("assigneeId"),
                });
                break;
            case "unlink":
                await send("unlink", { targetId: editing.id! });
                break;
            case "alternative":
                await send("alternative", {
                    title: get("title"),
                    body: get("body"),
                });
                break;
            case "choose":
                await send("choose", {
                    alternativeId: editing.id!,
                    reason: get("reason"),
                });
                break;
        }
        set(undefined);
    }
    return (
        <section className="section graph-panel" aria-label="方案与分工">
            <div className="row wrap between">
                <h2>方案与分工</h2>
                <div className="row wrap">
                    {value && (
                        <button
                            type="button"
                            className="quiet meta"
                            onClick={reload}
                        >
                            刷新分工
                        </button>
                    )}
                    {value && mutable && (
                        <button
                            type="button"
                            onClick={() => set({ name: "alternative" })}
                        >
                            提出方案
                        </button>
                    )}
                </div>
            </div>
            {feedback}
            {value && (
                <>
                    <Options
                        value={value}
                        person={person}
                        select={
                            manage
                                ? (id) => set({ name: "choose", id })
                                : undefined
                        }
                    />
                    {value.edges.map((edge) => (
                        <Relation
                            key={edge.id}
                            edge={edge}
                            person={person}
                            remove={
                                manage && !edge.incoming
                                    ? () => set({ name: "unlink", id: edge.id })
                                    : undefined
                            }
                        />
                    ))}
                    {manage && (
                        <div className="row wrap">
                            <button
                                type="button"
                                onClick={() => set({ name: "decompose" })}
                            >
                                分解并指派
                            </button>
                            <button
                                type="button"
                                className="quiet"
                                onClick={() => set({ name: "edge" })}
                            >
                                关联已有事项
                            </button>
                        </div>
                    )}
                </>
            )}
            {mode && (
                <Dialog title={headings[mode]} onClose={() => set(undefined)}>
                    <Form
                        onSubmit={submit}
                        submit={"确认" + headings[mode]}
                        danger={mode === "unlink"}
                    >
                        {mode === "edge" && (
                            <TargetPicker path={path} item={item} />
                        )}
                        {mode === "decompose" && (
                            <>
                                <label>
                                    子项标题
                                    <input
                                        name="title"
                                        required
                                        maxLength={300}
                                    />
                                </label>
                                <label>
                                    工作内容
                                    <textarea
                                        name="description"
                                        maxLength={100000}
                                    />
                                </label>
                                <label>
                                    子项执行人
                                    <select
                                        name="assigneeId"
                                        required
                                        defaultValue={item.ownerId}
                                    >
                                        {members.map((m) => (
                                            <option key={m.id} value={m.id}>
                                                {m.handle}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                            </>
                        )}
                        {(mode === "edge" || mode === "decompose") && (
                            <label className="row">
                                <input
                                    name="required"
                                    type="checkbox"
                                    defaultChecked
                                />
                                必要交付，未完成时阻止本项送验
                            </label>
                        )}
                        {mode === "alternative" && (
                            <>
                                <label>
                                    方案名称
                                    <input
                                        name="title"
                                        maxLength={300}
                                        required
                                    />
                                </label>
                                <label>
                                    方案内容与取舍
                                    <textarea
                                        name="body"
                                        required
                                        maxLength={100000}
                                    />
                                </label>
                            </>
                        )}
                        {mode === "choose" && (
                            <>
                                <strong>
                                    {
                                        value?.alternatives.find(
                                            (a) => a.id === editing.id,
                                        )?.title
                                    }
                                </strong>
                                <label>
                                    选定理由
                                    <textarea
                                        name="reason"
                                        required
                                        maxLength={100000}
                                    />
                                </label>
                            </>
                        )}
                        {mode === "unlink" && (
                            <p>
                                解除与「
                                {
                                    value?.edges.find(
                                        (e) => e.id === editing.id,
                                    )?.title
                                }
                                」的关联，不删除事项或历史签署。
                            </p>
                        )}
                    </Form>
                </Dialog>
            )}
        </section>
    );
}

function Selector({
    item,
    onSelect,
}: {
    item: ItemDetail;
    onSelect: (annotation: Annotation | undefined) => void;
}) {
    const [target, setTarget] = useState("");
    const [quote, setQuote] = useState("");
    const candidate = item.candidates.find((c) => c.id === target);
    const original = candidate?.body ?? item.source?.quote;
    function selectRange(area: HTMLTextAreaElement) {
        if (!original) return;
        let { selectionStart: start, selectionEnd: end } = area;
        // Textareas collapse CRLF to one code unit; the immutable version does not.
        if (original.includes("\r\n")) {
            for (let i = 0; i < end; i++)
                if (original[i] === "\r" && original[i + 1] === "\n") {
                    if (i < start) start++;
                    end++;
                    i++;
                }
        }
        const quote = original.slice(start, end);
        setQuote(quote);
        onSelect(
            !quote.trim() || quote.length > 4096
                ? undefined
                : candidate
                  ? {
                        kind: "candidate",
                        candidateId: candidate.id,
                        start,
                        end,
                        quote,
                    }
                  : {
                        kind: "source",
                        revision: item.source!.revision,
                        start,
                        end,
                        quote,
                    },
        );
    }
    return (
        <>
            <label>
                批注位置
                <select
                    defaultValue=""
                    name="target"
                    onChange={(event) => {
                        setTarget(event.target.value);
                        setQuote("");
                        onSelect(undefined);
                    }}
                >
                    <option value="">整个事项</option>
                    {item.source && (
                        <option value="source">
                            原文 · 修订 {item.source.revision}
                        </option>
                    )}
                    {item.candidates.map((c) => (
                        <option key={c.id} value={c.id}>
                            候选 V{c.version}
                        </option>
                    ))}
                </select>
            </label>
            {target && original && (
                <>
                    <label>
                        选中要批注的文字
                        <textarea
                            key={target}
                            readOnly
                            rows={5}
                            defaultValue={original}
                            onSelect={(event) =>
                                selectRange(event.currentTarget)
                            }
                        />
                    </label>
                    <span role="status" className="meta">
                        {quote.length > 4096
                            ? "选区过长，请缩短至 4096 个字符以内"
                            : quote.trim()
                              ? "已选中：" + quote
                              : "用鼠标或 Shift + 方向键选择一段文字"}
                    </span>
                </>
            )}
        </>
    );
}
function Citation({ entry, item }: { entry: Comment; item: ItemDetail }) {
    const a = entry.annotation;
    if (!a) return null;
    if (a.kind === "hidden") return <span className="meta">受限来源</span>;
    if (a.kind === "source") {
        const { documentId, quote, revision, blockId, start, end } = a.source;
        return (
            <blockquote>
                <Link
                    to="/documents/$id"
                    params={{ id: documentId }}
                    search={{
                        fromItem: item.id,
                        revision,
                        blockId,
                        start,
                        end,
                    }}
                >
                    原文 · 修订 {revision}
                </Link>
                <p className="prose-text">{quote}</p>
            </blockquote>
        );
    }
    const body = item.candidates.find((c) => c.id === a.candidateId)?.body;
    return (
        <details>
            <summary>
                候选 V{a.version} · 「{a.quote}」
            </summary>
            {body && (
                <p className="prose-text">
                    {body.slice(0, a.start)}
                    <mark>{a.quote}</mark>
                    {body.slice(a.end)}
                </p>
            )}
        </details>
    );
}
export function CommentPanel(props: Props) {
    const { item } = props;
    const { path, members, person, send } = usePanel(props);
    const { value, feedback } = useRead(
        path + "/comments",
        comments,
        item.revision,
    );
    const [draft, set] = useState<{ parent?: Comment }>();
    const [error, fail] = useState("");
    const annotation = useRef<Annotation | undefined>(undefined);
    const hash = useRouterState({ select: (s) => s.location.hash });
    useEffect(() => {
        if (value && hash.startsWith("comment-"))
            document.getElementById(hash)?.focus();
    }, [hash, value]);
    function open(parent?: Comment) {
        annotation.current = undefined;
        fail("");
        set({ parent });
    }
    async function submit(data: FormData) {
        if (data.get("target") && !annotation.current) {
            fail("请选择要批注的文字，最多 4096 个字符。");
            return;
        }
        await send("comment", {
            body: String(data.get("body")),
            mentions: data.getAll("mentions").map(String),
            parentId: draft?.parent?.id,
            annotation: annotation.current,
        });
        set(undefined);
    }
    const byId = new Map(value?.map((c) => [c.id, c]));
    return (
        <section className="section graph-panel" aria-label="讨论与批注">
            <div className="row wrap between">
                <h2>讨论与批注{value?.length ? " · " + value.length : ""}</h2>
                {value && (
                    <button type="button" onClick={() => open()}>
                        写评论
                    </button>
                )}
            </div>
            {feedback}
            {value?.map((entry) => {
                const parent = entry.parentId
                    ? byId.get(entry.parentId)
                    : undefined;
                return (
                    <article
                        key={entry.id}
                        id={"comment-" + entry.id}
                        tabIndex={-1}
                        className="graph-line"
                    >
                        <div className="row wrap meta">
                            <strong>{person(entry.authorId)}</strong>
                            <time dateTime={entry.createdAt}>
                                {when(entry.createdAt)}
                            </time>
                            {entry.questionId && (
                                <a href={"#question-" + entry.questionId}>
                                    复核问题：
                                    {item.questions
                                        .find((q) => q.id === entry.questionId)
                                        ?.body.slice(0, 36)}
                                </a>
                            )}
                            {parent && (
                                <a href={"#comment-" + parent.id}>
                                    回复 {person(parent.authorId)}：
                                    {parent.body.slice(0, 36)}
                                </a>
                            )}
                        </div>
                        <Citation entry={entry} item={item} />
                        <p className="prose-text">{entry.body}</p>
                        <div className="row wrap meta">
                            {entry.mentions.map((id) => (
                                <span key={id}>@{person(id)}</span>
                            ))}
                            <button
                                type="button"
                                className="quiet"
                                onClick={() => open(entry)}
                            >
                                回复
                            </button>
                        </div>
                    </article>
                );
            })}
            {draft && (
                <Dialog
                    title={draft.parent ? "回复评论" : "写评论"}
                    onClose={() => set(undefined)}
                >
                    <Form
                        onSubmit={submit}
                        submit={draft.parent ? "发表回复" : "发表评论"}
                    >
                        {draft.parent && (
                            <blockquote>
                                {draft.parent.body.slice(0, 200)}
                            </blockquote>
                        )}
                        <label>
                            评论内容
                            <textarea name="body" required maxLength={100000} />
                        </label>
                        {(item.source || item.candidates.length > 0) && (
                            <Selector
                                item={item}
                                onSelect={(a) => {
                                    annotation.current = a;
                                    fail("");
                                }}
                            />
                        )}
                        {members.length > 1 && (
                            <details>
                                <summary>提及成员</summary>
                                {members.map((m) => (
                                    <label key={m.id} className="row">
                                        <input
                                            type="checkbox"
                                            name="mentions"
                                            value={m.id}
                                        />
                                        @{m.handle}
                                    </label>
                                ))}
                            </details>
                        )}
                        {error && <Notice>{error}</Notice>}
                    </Form>
                </Dialog>
            )}
        </section>
    );
}

import { useLayoutEffect, useRef, useState } from "react";
import { Link, useRouterState, useSearch } from "@tanstack/react-router";
import { ArrowUpRight, History, RotateCw } from "lucide-react";
import {
    itemDetail,
    type ItemDetail,
    type ItemCommand,
} from "../../../shared/items.ts";
import type { Source } from "../../../shared/documents.ts";
import { canCommand } from "../../../shared/transitions.ts";
import { ApiError, message } from "../api.ts";
import { Resource, ResourceShell, when, type Place } from "../resource.tsx";
import { NotFound } from "../identity/workspace.tsx";
import { useLogin } from "../identity/session.tsx";
import { useOperation } from "../operations.ts";
import { Dialog, Form, Notice } from "../ui.tsx";
import { Status } from "./status.tsx";

const actions: Record<ItemCommand["type"] | "create", string> = {
    create: "创建事项",
    expand: "展开为标准事项",
    start: "开始处理",
    assign: "指派执行人",
    ask: "提出问题",
    answer: "答复问题",
    decide: "确认决策",
    propose: "起草约定",
    requestConfirmation: "提交确认",
    activate: "固定约定",
    submit: "提交结果",
    abandon: "放弃候选",
    verify: "核对条件",
    requestReview: "提交验收",
    accept: "验收通过",
    return: "退回修改",
    cancel: "取消事项",
    restore: "恢复处理",
    reopen: "重开纠错",
};
const locations = {
    none: "",
    current: "原文",
    moved: "已定位到新修订，请复核变化",
    ambiguous: "选区有多个匹配，请人工复核",
    removed: "原块已删除，请人工复核",
    hidden: "没有权限查看来源",
    changed: "选区或上下文已变化，请人工复核",
};
function sourceSearch({ revision, blockId, start, end }: Source) {
    return { revision, blockId, start, end };
}
function SourceLinks({ item }: { item: ItemDetail }) {
    const { source, locatedSource, sourceStatus } = item;
    const { queue } = useSearch({ strict: false });
    const hash = useRouterState({ select: (state) => state.location.hash });
    const original = useRef<HTMLAnchorElement>(null);
    useLayoutEffect(() => {
        if (hash === "source") original.current?.focus();
    }, [hash]);
    if (!source)
        return sourceStatus === "hidden" ? (
            <Notice>{locations.hidden}</Notice>
        ) : null;
    const params = { id: source.documentId };
    return (
        <div className="source-note" id="source">
            <blockquote>{source.quote}</blockquote>
            <div className="row wrap meta">
                <Link
                    to="/documents/$id"
                    params={params}
                    ref={original}
                    search={{
                        ...sourceSearch(source),
                        fromItem: item.id,
                        queue,
                    }}
                >
                    查看原文 · 修订 {source.revision}
                    <ArrowUpRight />
                </Link>
                {sourceStatus !== "current" && (
                    <>
                        <span>{locations[sourceStatus]}</span>
                        <Link
                            to="/documents/$id"
                            params={params}
                            search={{
                                ...(locatedSource
                                    ? sourceSearch(locatedSource)
                                    : {}),
                                fromItem: item.id,
                                queue,
                            }}
                        >
                            查看最新正文
                        </Link>
                    </>
                )}
            </div>
        </div>
    );
}
type Intent<T = ItemCommand> = T extends ItemCommand
    ? Omit<T, "revision" | "operationId">
    : never;
export type Send = (intent: Intent) => Promise<void>;
function Controls({ item, send }: { item: ItemDetail; send: Send }) {
    const [confirm, setConfirm] = useState<"cancel" | "expand">();
    const { status } = item;
    return (
        <div className="row wrap controls">
            {canCommand(status, "start") && (
                <Form
                    submit="开始处理"
                    onSubmit={() => send({ type: "start" })}
                />
            )}
            {canCommand(status, "expand") && item.kind === "quick" && (
                <button type="button" onClick={() => setConfirm("expand")}>
                    展开为标准事项
                </button>
            )}
            {canCommand(status, "reopen") && (
                <Form
                    submit="重开纠错"
                    onSubmit={() => send({ type: "reopen" })}
                />
            )}
            {canCommand(status, "restore") && (
                <Form
                    submit="恢复处理"
                    onSubmit={() => send({ type: "restore" })}
                />
            )}
            {canCommand(status, "cancel") && (
                <button
                    type="button"
                    className="quiet"
                    onClick={() => setConfirm("cancel")}
                >
                    取消事项
                </button>
            )}
            {confirm && (
                <Dialog
                    title={actions[confirm]}
                    onClose={() => setConfirm(undefined)}
                >
                    <Form
                        submit={"确认" + actions[confirm]}
                        danger={confirm === "cancel"}
                        onSubmit={async () => {
                            await send({ type: confirm });
                            setConfirm(undefined);
                        }}
                    >
                        <p>
                            {confirm === "cancel"
                                ? "取消后将保留历史，恢复前不能再提交结果。"
                                : "保留原编号、说明和历史。后续交稿需要明确分工和验收条件。"}
                        </p>
                    </Form>
                </Dialog>
            )}
        </div>
    );
}
function QuickDelivery({
    item,
    send,
    owner,
}: {
    item: ItemDetail;
    send: Send;
    owner: boolean;
}) {
    const active = item.rounds.find(
        (r) => r.roundId === item.roundId && r.status === "pending",
    );
    const latest = item.candidates.at(-1);
    const baseline = active && {
        roundId: active.roundId,
        agreementId: active.agreementId,
        candidateId: active.candidateId,
        evidence: active.evidence,
    };
    return (
        <section className="section stack">
            {latest && (
                <div className="result">
                    <h2>
                        {item.status === "done" ? "已确认结果" : "处理结果"} · V
                        {latest.version}
                    </h2>
                    <p className="prose-text">{latest.body}</p>
                    <div className="meta">
                        验收条件：{item.agreements.at(-1)?.conditions[0].body}
                    </div>
                    {item.rounds
                        .filter((r) => r.candidateId === latest.id)
                        .flatMap((r) =>
                            r.signatures.map((s) => (
                                <div className="meta" key={r.roundId}>
                                    {s.reason
                                        ? "退回原因：" + s.reason
                                        : "已签署并交付 · " + when(s.createdAt)}
                                </div>
                            )),
                        )}
                    {owner && baseline && (
                        <div className="row wrap">
                            <Form
                                submit={"确认结果 V" + latest.version}
                                onSubmit={() =>
                                    send({ type: "accept", baseline })
                                }
                            />
                            <details>
                                <summary>退回修改</summary>
                                <Form
                                    submit="确认退回"
                                    onSubmit={(data) =>
                                        send({
                                            type: "return",
                                            baseline,
                                            reason: String(data.get("reason")),
                                        })
                                    }
                                >
                                    <label>
                                        退回原因
                                        <textarea
                                            required
                                            name="reason"
                                            maxLength={100000}
                                        />
                                    </label>
                                </Form>
                            </details>
                        </div>
                    )}
                </div>
            )}
            {owner && canCommand(item.status, "submit") && !active && (
                <Form
                    className="stack action-form"
                    submit="提交处理结果"
                    onSubmit={(data) =>
                        send({ type: "submit", body: String(data.get("body")) })
                    }
                >
                    <label>
                        处理结果
                        <textarea
                            required
                            name="body"
                            maxLength={100000}
                            placeholder="写下完成了什么，以及如何核对。"
                        />
                    </label>
                </Form>
            )}
            {item.candidates.length > 1 && (
                <details>
                    <summary>查看之前的结果</summary>
                    {item.candidates.slice(0, -1).map((v) => (
                        <p key={v.id} className="prose-text">
                            V{v.version} · {v.body}
                        </p>
                    ))}
                </details>
            )}
        </section>
    );
}
function ItemView({ initial, place }: { initial: ItemDetail; place: Place }) {
    const { api, session } = useLogin();
    const [item, setItem] = useState(initial);
    const [conflict, setConflict] = useState<ItemDetail>();
    const [revoked, setRevoked] = useState(false);
    const [refreshError, setRefreshError] = useState("");
    const post = useOperation(item.workspaceId);
    const owner = session.user.id === item.ownerId;
    const path = "/items/" + item.id;
    const names = new Map(place.workspace.members.map((m) => [m.id, m.handle]));
    const person = (id: string) => names.get(id) ?? "已离开成员";
    async function load() {
        try {
            return await api.get(path, itemDetail);
        } catch (e) {
            if (e instanceof ApiError && e.status === 404) setRevoked(true);
            throw e;
        }
    }
    const send: Send = async (intent) => {
        try {
            await post(path + "/commands", "item." + intent.type, {
                ...intent,
                revision: item.revision,
            });
        } catch (e) {
            if (e instanceof ApiError && e.status === 409)
                setConflict(await load());
            if (e instanceof ApiError && e.status === 404) await load();
            throw e;
        }
        setItem(await load());
        setConflict(undefined);
    };
    if (revoked) return <NotFound title="事项详情" />;
    return (
        <article className="item-view">
            <div className="row wrap between">
                <div className="row wrap meta">
                    <Status value={item.status} />
                    <span>
                        {item.kind === "quick" ? "快速事项" : "标准事项"}
                    </span>
                    <span>负责人 · {person(item.ownerId)}</span>
                </div>
                <button
                    type="button"
                    className="quiet meta"
                    onClick={() =>
                        void load()
                            .then((next) => {
                                setRefreshError("");
                                if (next.revision !== item.revision)
                                    setConflict(next);
                                else setItem(next);
                            })
                            .catch((e) => setRefreshError(message(e)))
                    }
                >
                    <RotateCw />
                    检查更新
                </button>
            </div>
            {refreshError && <Notice>{refreshError}</Notice>}
            <h1>{item.title}</h1>
            {item.description && (
                <p className="prose-text muted">{item.description}</p>
            )}
            <SourceLinks item={item} />
            {conflict && (
                <div className="conflict stack" role="alert">
                    <h2>验收或操作依据已有变化</h2>
                    <p>
                        当前页为修订 {item.revision}，最新为修订{" "}
                        {conflict.revision}。切换将放弃本页未提交的内容。
                    </p>
                    <p className="prose-text">
                        {conflict.candidates.at(-1)?.body ?? conflict.title}
                    </p>
                    <button
                        type="button"
                        onClick={() => {
                            setItem(conflict);
                            setConflict(undefined);
                        }}
                    >
                        查看最新事项
                    </button>
                </div>
            )}
            <div key={item.revision}>
                {item.questions.map((q) => (
                    <div className="section" key={q.id}>
                        <h2>待答复 · {person(q.respondentId)}</h2>
                        <p className="prose-text">{q.body}</p>
                        {q.blocking && (
                            <p className="meta">需要负责人明确决定后才能送验</p>
                        )}
                    </div>
                ))}
                {item.kind === "quick" && (
                    <QuickDelivery item={item} send={send} owner={owner} />
                )}
                {owner && <Controls item={item} send={send} />}
            </div>
            <details className="section activity">
                <summary>
                    <History />
                    操作记录 · {item.history.length}
                </summary>
                {item.history.map((h) => (
                    <div className="line" key={h.id}>
                        <span>
                            {person(h.actorId)} ·{" "}
                            {
                                actions[
                                    h.command.slice(5) as keyof typeof actions
                                ]
                            }
                        </span>
                        <time className="meta" dateTime={h.createdAt}>
                            {when(h.createdAt)}
                        </time>
                    </div>
                ))}
            </details>
        </article>
    );
}
export function ItemPage({ id }: { id: string }) {
    return (
        <Resource
            path={"/items/" + encodeURIComponent(id)}
            schema={itemDetail}
            title="事项详情"
        >
            {(item) => (
                <ResourceShell scope={item}>
                    {(place) => <ItemView initial={item} place={place} />}
                </ResourceShell>
            )}
        </Resource>
    );
}

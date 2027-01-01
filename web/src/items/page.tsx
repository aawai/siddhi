import { useLayoutEffect, useRef, useState } from "react";
import {
    Link,
    useBlocker,
    useRouterState,
    useSearch,
} from "@tanstack/react-router";
import { ArrowUpRight, History, RotateCw } from "lucide-react";
import {
    itemDetail,
    type ItemDetail,
    type ItemCommand,
} from "../../../shared/items.ts";
import type { Source } from "../../../shared/documents.ts";
import { canCommand } from "../../../shared/transitions.ts";
import { ApiError, message } from "../api.ts";
import {
    Resource,
    ResourceShell,
    participants,
    when,
    type Place,
} from "../resource.tsx";
import { NotFound } from "../identity/workspace.tsx";
import { useLogin } from "../identity/session.tsx";
import { useOperation } from "../operations.ts";
import { Dialog, Form, Notice } from "../ui.tsx";
import { Status } from "./status.tsx";
import { Clarification } from "./clarification.tsx";
import { AgreementEditor, agreementSummary } from "./agreement.tsx";
import { candidateSummary } from "../delivery/version.tsx";
import { Delivery } from "../delivery/panel.tsx";
import { readRange, RevisionFields } from "../delivery/actions.tsx";
import { ItemPlanning } from "../planning/panel.tsx";
import { GitPanel } from "../git/panel.tsx";
import { DelegationPanel } from "../delegation/panel.tsx";
import { ExecutionPanel } from "../execution/panel.tsx";
import { Approvals } from "../approvals/panel.tsx";
import { HandoffPanel } from "../handoffs/panel.tsx";
import { AttachmentPanel } from "../attachments/panel.tsx";
import { Provenance } from "../imports/panel.tsx";
import { GraphPanel, CommentPanel } from "../graph/panel.tsx";
import { ItemKnowledge } from "../knowledge/panel.tsx";
import { ImpactPanel } from "../clauses/panel.tsx";
import { Compare } from "../compare.tsx";
import type { StandardProps } from "./standard.ts";
import "./standard.css";

const actions = {
    plan: "更新计划",
    handoff: "交接工作",
    transferOwner: "移交事项",
    transferAnswer: "改派答复人",
    edge: "关联事项",
    unlink: "解除关联",
    decompose: "分解并指派",
    alternative: "提出方案",
    choose: "选定方案",
    comment: "发表评论",
    conflict: "标记答复矛盾",
    maintain: "维持原决定",
    review: "复核问题",
    create: "创建事项",
    expand: "展开为标准事项",
    start: "开始处理",
    assign: "指派执行人",
    reselect: "复核并更新原文",
    ask: "提出问题",
    answer: "答复问题",
    decide: "确认决策",
    propose: "起草约定",
    requestConfirmation: "提交确认",
    activate: "固定约定",
    submit: "提交结果",
    abandon: "放弃候选",
    restoreCandidate: "恢复为新候选",
    approveException: "批准例外",
    approvePublish: "授权发布",
    recordPublish: "核对发布回执",
    verify: "核对条件",
    requestReview: "提交验收",
    accept: "验收通过",
    return: "退回修改",
    expandRevision: "扩大修订范围",
    cancel: "取消事项",
    restore: "恢复处理",
    reopen: "重开纠错",
} satisfies Record<ItemCommand["type"] | "create", string> &
    Record<string, string>;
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
function SourceLinks({ item, userId, send }: StandardProps) {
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
    const editable =
        item.ownerId === userId && canCommand(item.status, "reselect");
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
            {editable && sourceStatus !== "current" && (
                <div className="review-source row wrap">
                    {locatedSource && (
                        <Form
                            replacesForms
                            submit={
                                "确认新位置 · 修订 " + locatedSource.revision
                            }
                            onSubmit={() =>
                                send({
                                    type: "reselect",
                                    source: locatedSource,
                                })
                            }
                        />
                    )}
                    <Link
                        to="/documents/$id"
                        params={params}
                        search={{
                            fromItem: item.id,
                            queue,
                            reviewItemRevision: item.revision,
                        }}
                    >
                        在最新正文重选
                    </Link>
                </div>
            )}
            {item.sourceHistory.length > 0 && (
                <details className="old-sources">
                    <summary>查看之前的选区</summary>
                    {item.sourceHistory.map((old) => (
                        <p key={old.revision}>
                            <Link
                                to="/documents/$id"
                                params={{ id: old.documentId }}
                                search={{
                                    ...sourceSearch(old),
                                    fromItem: item.id,
                                    queue,
                                }}
                            >
                                修订 {old.revision} · {old.quote}
                            </Link>
                        </p>
                    ))}
                </details>
            )}
        </div>
    );
}
type Intent<T = ItemCommand> = T extends ItemCommand
    ? Omit<T, "revision" | "operationId">
    : never;
export type Send = (intent: Intent) => Promise<void>;
function Controls({
    item,
    send,
    owner,
}: {
    item: ItemDetail;
    send: Send;
    owner: boolean;
}) {
    const [confirm, setConfirm] = useState<"cancel" | "expand">();
    const { status } = item;
    const accepted =
        item.kind === "standard" &&
        status === "done" &&
        item.agreements.some(
            (a) =>
                a.id === item.agreementId &&
                a.status === "active" &&
                !a.revoked,
        ) &&
        item.candidates.find(
            (c) =>
                c.id === item.acceptedId && c.agreementId === item.agreementId,
        );
    return (
        <div className="row wrap controls">
            {canCommand(status, "start") && (
                <Form
                    submit="开始处理"
                    onSubmit={() => send({ type: "start" })}
                />
            )}
            {owner && canCommand(status, "expand") && item.kind === "quick" && (
                <button type="button" onClick={() => setConfirm("expand")}>
                    展开为标准事项
                </button>
            )}
            {owner && canCommand(status, "reopen") && (
                <Form
                    submit="重开纠错"
                    onSubmit={(data) => {
                        const range = readRange(data);
                        return send({
                            type: "reopen",
                            correction:
                                accepted && range
                                    ? {
                                          sourceId: accepted.id,
                                          range,
                                          reason: String(data.get("reason")),
                                      }
                                    : undefined,
                        });
                    }}
                >
                    {accepted && (
                        <RevisionFields body={accepted.body} correction />
                    )}
                </Form>
            )}
            {owner && canCommand(status, "restore") && (
                <Form
                    submit="恢复处理"
                    onSubmit={() => send({ type: "restore" })}
                />
            )}
            {owner && canCommand(status, "cancel") && (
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
                        replacesForms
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
    const delivered = item.candidates.find((v) => v.id === item.deliveredId);
    const signed = new Map<
        string,
        ItemDetail["rounds"][number]["signatures"][number]
    >();
    for (const round of item.rounds) {
        const signature = round.signatures[0];
        if (signature) signed.set(round.candidateId, signature);
    }
    function signatureOf(id: string) {
        const signature = signed.get(id);
        return (
            signature && (
                <p className="meta prose-text">
                    {signature.verdict === "returned"
                        ? "退回原因：" + signature.reason
                        : "已签署并交付"}{" "}
                    · {when(signature.createdAt)}
                </p>
            )
        );
    }
    const baseline = active && {
        roundId: active.roundId,
        agreementId: active.agreementId,
        candidateId: active.candidateId,
        evidence: active.evidence,
    };
    return (
        <section className="section stack">
            {latest && (
                <div
                    id={"candidate-" + latest.id}
                    className="result"
                    tabIndex={-1}
                >
                    <h2>
                        {item.status === "done" ? "已确认结果" : "处理结果"} · V
                        {latest.version}
                    </h2>
                    <p className="prose-text">{latest.body}</p>
                    <div className="meta">
                        验收条件：{item.agreements.at(-1)?.conditions[0].body}
                    </div>
                    {signatureOf(latest.id)}
                    {delivered &&
                        (item.status !== "done" ||
                            delivered.id !== latest.id) && (
                            <strong>
                                当前认可并交付：V{delivered.version}
                            </strong>
                        )}
                    {owner && baseline && (
                        <div className="row wrap">
                            <Form
                                replacesForms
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
                        <div
                            key={v.id}
                            id={"candidate-" + v.id}
                            className="result"
                            tabIndex={-1}
                        >
                            <p className="prose-text">
                                V{v.version} · {v.body}
                            </p>
                            {signatureOf(v.id)}
                        </div>
                    ))}
                </details>
            )}
        </section>
    );
}
function sourceChanged(before: ItemDetail, after: ItemDetail) {
    return (
        before.sourceStatus !== after.sourceStatus ||
        before.source?.revision !== after.source?.revision ||
        before.locatedSource?.revision !== after.locatedSource?.revision
    );
}

function summary(item: ItemDetail, person: StandardProps["person"]) {
    const { source, sourceStatus, locatedSource, assigneeId } = item;
    const last = item.history.at(-1);
    return [
        last &&
            `最近操作：${person(last.actorId)} · ${actions[last.command.slice(5) as keyof typeof actions]}`,
        assigneeId && `已指派：${person(assigneeId)}`,
        source && `原文修订 ${source.revision}：${source.quote}`,
        sourceStatus === "current"
            ? "原文仍为当前修订"
            : locations[sourceStatus],
        locatedSource &&
            sourceStatus !== "current" &&
            `最新定位 · 修订 ${locatedSource.revision}：${locatedSource.quote}`,
        ...item.questions.flatMap((q, i) => {
            const answer = q.answers.at(-1);
            const decision = q.decisions.at(-1);
            return [
                `问题 ${i + 1} · ${q.blocking ? "需正式决定" : "不阻塞送验"}：${q.body}`,
                ...(answer?.itemRevision === null && q.answers.length > 1
                    ? q.answers.map((a) => `升级前答复（先后不明）：${a.body}`)
                    : [answer && `答复 ${q.answers.length}：${answer.body}`]),
                decision && `决定 ${q.decisions.length}：${decision.body}`,
            ];
        }),
        ...item.agreements.flatMap((agreement) =>
            agreement.status === "superseded"
                ? []
                : agreementSummary(agreement, person),
        ),
        ...candidateSummary(item, person),
    ]
        .filter(Boolean)
        .join("\n");
}

// Inspect mounted forms only. A submission can discard edits in a sibling
// (e.g. expanding a quick item while its result is still being written).
function hasDraft(root: HTMLElement | null, submitted?: HTMLFormElement) {
    if (!root) return false;
    const changed = root.querySelector<HTMLButtonElement>(
        '[data-conditions-changed="true"]',
    );
    if (changed && changed.form !== submitted) return true;
    for (const field of root.querySelectorAll<
        HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
    >("input,textarea,select:not([data-browse-only])")) {
        if (field.form === submitted) continue;
        if (field instanceof HTMLSelectElement) {
            if (!field.selectedOptions[0]?.defaultSelected) return true;
        } else if (
            field instanceof HTMLInputElement &&
            field.type === "checkbox"
        ) {
            if (field.checked !== field.defaultChecked) return true;
        } else if (field.value !== field.defaultValue) return true;
    }
    return false;
}
function ItemView({ initial, place }: { initial: ItemDetail; place: Place }) {
    const { api, session } = useLogin();
    const [item, setItem] = useState(initial);
    const [conflict, setConflict] = useState<ItemDetail>();
    const [resetKey, reset] = useState(0);
    const [revoked, setRevoked] = useState(false);
    const [approvalVersion, refreshApprovals] = useState(0);
    const [checkoutVersion, refreshCheckouts] = useState(0);
    const [refreshError, setRefreshError] = useState("");
    const [writing, setWriting] = useState(false);
    const check = useRef(0);
    const forms = useRef<HTMLDivElement>(null);
    const edited = () =>
        hasDraft(forms.current) ||
        !!forms.current
            ?.closest("article")
            ?.querySelector("[data-plan-editor]");
    useBlocker({
        disabled: revoked,
        shouldBlockFn: ({ current, next }) =>
            current.pathname !== next.pathname &&
            edited() &&
            !window.confirm("事项中有未提交的内容，确定放弃并离开？"),
        enableBeforeUnload: edited,
    });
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
    async function onChanged() {
        const next = await load();
        check.current++;
        // A planning mutation must not silently rebase a decision editor that
        // was opened against different text, or discard an unrelated draft.
        if (
            sourceChanged(item, next) ||
            next.revision > item.revision + 1 ||
            hasDraft(forms.current)
        ) {
            setConflict(next);
            return;
        }
        setItem((current) =>
            current.revision > next.revision ? current : next,
        );
        setConflict(undefined);
        setRefreshError("");
    }
    const team = { item, place, onChanged };
    const hash = useRouterState({ select: (s) => s.location.hash });
    useLayoutEffect(() => {
        if (
            !/^(question|decision|candidate|comment|execution)-[a-f0-9-]{36}$/.test(
                hash,
            )
        )
            return;
        const focus = () => {
            const node = document.getElementById(hash);
            if (!node) return false;
            for (
                let parent = node.parentElement;
                parent;
                parent = parent.parentElement
            )
                if (parent instanceof HTMLDetailsElement) parent.open = true;
            node.tabIndex = -1;
            node.focus({ preventScroll: true });
            node.scrollIntoView({ block: "center" });
            return true;
        };
        if (focus()) return;
        const observer = new MutationObserver(() => {
            if (focus()) observer.disconnect();
        });
        observer.observe(document.body, { childList: true, subtree: true });
        return () => observer.disconnect();
    }, [hash]);
    async function checkUpdates() {
        const request = ++check.current;
        try {
            const next = await load();
            if (request !== check.current) return;
            setRefreshError("");
            if (next.revision !== item.revision || sourceChanged(item, next))
                setConflict(next);
        } catch (e) {
            if (request === check.current) setRefreshError(message(e));
        }
    }
    const send: Send = async (intent) => {
        setWriting(true);
        try {
            await apply(intent);
        } finally {
            setWriting(false);
        }
    };
    const apply: Send = async (intent) => {
        let receipt;
        try {
            receipt = await post(path + "/commands", "item." + intent.type, {
                ...intent,
                revision: item.revision,
            });
        } catch (e) {
            if (e instanceof ApiError && e.status === 409) {
                const latest = await load();
                check.current++;
                setConflict(latest);
            }
            if (e instanceof ApiError && e.status === 422 && item.source)
                await checkUpdates();
            if (e instanceof ApiError && e.status === 404) await load();
            throw e;
        }
        const updated = await load();
        check.current++;
        if (
            updated.revision !== receipt.revision ||
            (intent.type !== "reselect" && sourceChanged(item, updated))
        ) {
            setConflict(updated);
            return;
        }
        setItem((current) =>
            current.revision > updated.revision ? current : updated,
        );
        setConflict(undefined);
        setRefreshError("");
    };
    if (revoked) return <NotFound title="事项详情" />;
    const standard = item.kind === "standard";
    const props: StandardProps = {
        item,
        send,
        userId: session.user.id,
        person,
        members: participants(place, item.private, session.user.id),
    };
    return (
        <article className={standard ? "item-view standard-item" : "item-view"}>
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
                    onClick={checkUpdates}
                >
                    <RotateCw />
                    检查更新
                </button>
            </div>
            {refreshError && <Notice>{refreshError}</Notice>}
            <h1>{item.title}</h1>
            <ItemPlanning {...team} />
            {item.description && (
                <p className="prose-text muted">{item.description}</p>
            )}
            <Provenance itemId={item.id} />
            {conflict && (
                <div className="conflict stack" role="alert">
                    <h2>验收或操作依据已有变化</h2>
                    <p>
                        {item.revision === conflict.revision
                            ? "事项修订未变，请核对原文与定位状态。"
                            : `当前页为修订 ${item.revision}，最新为修订 ${conflict.revision}。`}
                        切换将放弃本页未提交的内容。
                    </p>
                    <Compare
                        before={{
                            label: "本页依据",
                            text: summary(item, person),
                        }}
                        after={{
                            label: "最新依据",
                            text: summary(conflict, person),
                        }}
                    />
                    <button
                        type="button"
                        onClick={() => {
                            check.current++;
                            setItem(conflict);
                            reset((n) => n + 1);
                            setConflict(undefined);
                        }}
                    >
                        查看最新事项
                    </button>
                </div>
            )}
            {item.publicationHold && (
                <p className="notice" role="status">
                    恢复点后有未决发布。请宿主管理员核对原操作，核销前不能变更事项或移交私有发布。
                </p>
            )}
            <div
                key={resetKey}
                ref={forms}
                inert={writing || item.publicationHold}
                onSubmitCapture={(event) => {
                    const form = event.target;
                    if (
                        form instanceof HTMLFormElement &&
                        form.dataset.replacesForms &&
                        hasDraft(forms.current, form) &&
                        !window.confirm(
                            "此操作可能会放弃其他表单中未提交的内容，确定继续？",
                        )
                    ) {
                        event.preventDefault();
                        event.stopPropagation();
                    }
                }}
            >
                {standard ? (
                    <div className="review-columns">
                        <section
                            className="review-basis"
                            aria-label="原文与澄清"
                        >
                            <SourceLinks {...props} />
                            <Clarification {...props} />
                        </section>
                        <section
                            className="review-work"
                            aria-label="约定与交付"
                        >
                            <AgreementEditor {...props} />
                            <Delivery {...props} />
                        </section>
                    </div>
                ) : (
                    <QuickDelivery item={item} send={send} owner={owner} />
                )}
                {(owner ||
                    (standard &&
                        item.assigneeId === session.user.id &&
                        canCommand(item.status, "start"))) && (
                    <Controls
                        owner={owner}
                        key={item.status + item.kind}
                        item={item}
                        send={send}
                    />
                )}
            </div>
            <GraphPanel {...team} />
            {standard && <ImpactPanel {...team} />}
            <CommentPanel {...team} />
            <ItemKnowledge item={item} />
            <AttachmentPanel
                itemId={item.id}
                accessError={(reason, host) => {
                    if (
                        host &&
                        reason instanceof ApiError &&
                        [401, 403, 404].includes(reason.status)
                    )
                        setRevoked(true);
                    else if (!host) void checkUpdates();
                }}
            />
            <GitPanel
                item={item}
                reload={onChanged}
                onCheckout={() => refreshCheckouts((n) => n + 1)}
            />
            {standard && (
                <DelegationPanel
                    scope="item"
                    id={item.id}
                    onSaved={() => {
                        refreshCheckouts((n) => n + 1);
                        refreshApprovals((n) => n + 1);
                    }}
                />
            )}
            <ExecutionPanel
                {...team}
                checkoutVersion={checkoutVersion}
                members={props.members}
                onDenied={() => setRevoked(true)}
                onRunChanged={() => refreshApprovals((n) => n + 1)}
            />
            {standard && (
                <Approvals
                    key={item.id}
                    version={`${item.revision}:${approvalVersion}`}
                    itemId={item.id}
                />
            )}
            {!item.publicationHold && <HandoffPanel {...team} />}
            <details className="section activity">
                <summary>
                    <History />
                    操作记录 · {item.history.length}
                </summary>
                {item.history.map((h) => (
                    <div className="line" key={h.id}>
                        <span>
                            {person(h.actorId)} ·{" "}
                            {actions[
                                h.command.slice(5) as keyof typeof actions
                            ] ?? "更新事项"}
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

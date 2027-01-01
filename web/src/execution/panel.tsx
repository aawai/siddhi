import { useState } from "react";
import { RefreshCw, Waypoints } from "lucide-react";
import { receipt, type ItemDetail } from "../../../shared/items.ts";
import {
    executionDirectory,
    executionOverview,
    type ActionView,
    type ExecutionDirectory,
    type RunHistory,
    type NodeView,
    type ExecutionEvent,
    type RunCommand,
    type RunState,
    type ActionState,
} from "../../../shared/execution.ts";
import { ApiError, message } from "../api.ts";
import { deliveryBlock, type StandardProps } from "../items/standard.ts";
import { GitMaterial } from "../git/reference.tsx";
import {
    DecisionFields,
    readEvidence,
    decisionText,
} from "../delivery/decision-fields.tsx";
import { nodeLabel } from "./node.ts";
import { useLogin } from "../identity/session.tsx";
import { Dialog, Form, Notice } from "../ui.tsx";
import { useIntent } from "../operations.ts";
import { planningScope, ReadResult, useRead } from "../planning/read.tsx";
import { when, type Place } from "../resource.tsx";
import { Shadow } from "./shadow.tsx";
import { modes } from "../../../shared/hosted.ts";
import { HostedAction } from "./hosted.tsx";
import { Methods, Replacement } from "../methods/panel.tsx";
import { PlanAction, supports } from "./plan.tsx";
import { parseStudioCut, parseStudioTask } from "../../../shared/studio.ts";
import { RunPreview } from "../studio/preview.tsx";
import { StudioEditor } from "../studio/editor.tsx";
import { StudioSummary, StudioCommand } from "../studio/review.tsx";
import "./execution.css";

type Props = {
    item: ItemDetail;
    place: Place;
    onChanged: () => Promise<void>;
    onDenied: () => void;
    onRunChanged: () => void;
    checkoutVersion: number;
    members: StandardProps["members"];
};
const states: Record<RunState | ActionState, string> = {
    ready: "已就绪",
    active: "执行中",
    queued: "等待领取",
    claimed: "已领取",
    running: "执行中",
    waiting: "等待决定",
    submitted: "已提交 · 待核对",
    failed: "执行失败",
    stopping: "停止待核对",
    stopped: "已停止",
    review: "结果待复核",
};
const commands = {
    answer: "答复执行者",
    pause: "暂停",
    takeback: "接回行动",
    reconcile: "核对停止状态",
    retry: "新建尝试",
    reassign: "改派执行者",
    adopt: "采纳为候选",
};
const eventNames: Record<string, string> = {
    ...commands,
    queued: "等待领取",
    queue: "加入队列",
    claim: "领取成功",
    heartbeat: "续租",
    ask: "请求决定",
    continue: "继续执行",
    progress: "工作检查点",
    submit: "提交成果",
    fail: "执行失败",
    stopped: "确认停止",
    expired: "租约或授权已失效",
    disabled: "执行授权已撤销",
    cancel: "请求取消",
};
function Event({ event, itemId }: { event: ExecutionEvent; itemId: string }) {
    const p = event.payload;
    const cut =
        event.kind === "submit" &&
        "type" in p &&
        p.type === "submit" &&
        parseStudioCut(p.body)
            ? p
            : null;
    return (
        <div className="exec-event">
            <div className="row wrap between">
                <strong>
                    {event.isolated && (
                        <span className="exec-warning">迟到 · 已隔离 · </span>
                    )}
                    {eventNames[event.kind] ?? "运行更新"}
                </strong>
                <time className="meta" dateTime={event.createdAt}>
                    {when(event.createdAt)}
                </time>
            </div>
            {"reason" in p && p.reason && (
                <p className="exec-text">{p.reason}</p>
            )}
            {cut ? (
                <RunPreview
                    itemId={itemId}
                    body={cut.body}
                    attachmentIds={cut.attachmentIds}
                />
            ) : (
                "body" in p && <p className="exec-text">{p.body}</p>
            )}
            {"progress" in p && (
                <>
                    <p className="exec-text">{p.progress}</p>
                    {p.blockers && (
                        <p className="exec-warning">阻塞：{p.blockers}</p>
                    )}
                    <p>下一步：{p.next}</p>
                    {p.patch && (
                        <details>
                            <summary>取回未提交补丁</summary>
                            <pre>{p.patch}</pre>
                            <a
                                href={
                                    "data:text/x-diff;charset=utf-8," +
                                    encodeURIComponent(p.patch)
                                }
                                download={"checkpoint-" + event.id + ".patch"}
                            >
                                下载补丁
                            </a>
                        </details>
                    )}
                </>
            )}
            {"implementations" in p &&
                p.implementations.map((i) => (
                    <p className="meta" key={i.decisionId}>
                        落实：{i.change} · 依据：{i.evidence}
                    </p>
                ))}
            {event.git && <GitMaterial itemId={itemId} version={event.git} />}
            {!cut && "attachmentIds" in p && !!p.attachmentIds?.length && (
                <p>
                    随附 {p.attachmentIds.length} 份文件，请在事项附件中核对。
                </p>
            )}
        </div>
    );
}
function Attempt({
    itemId,
    run,
    directory,
}: {
    itemId: string;
    run: RunHistory;
    directory: ExecutionDirectory;
}) {
    const [detail, show] = useState(false);
    const events = run.events.filter((e) => e.kind !== "heartbeat");
    const node = directory.nodes.find((n) => n.id === run.nodeId);
    return (
        <div className="stack exec-history">
            <div className="row between wrap">
                <strong>
                    {node
                        ? nodeLabel(node)
                        : "原执行身份 · " + run.nodeId.slice(-12)}{" "}
                    · 第 {run.generation} 次尝试
                </strong>
                <span
                    className={
                        run.state === "failed" || run.state === "stopping"
                            ? "exec-warning"
                            : "meta"
                    }
                >
                    {run.state === "waiting" && run.answered
                        ? "已答复 · 待继续"
                        : states[run.state]}
                </span>
            </div>
            <p className="meta exec-text">运行：{run.id}</p>
            {run.state === "stopping" && (
                <Notice>
                    已撤销写入，尚未确认外部执行已停止。请先核对副作用再改派。
                </Notice>
            )}
            {run.expiresAt &&
                ["claimed", "running", "waiting"].includes(run.state) && (
                    <p className="meta">
                        本次租约至 {when(run.expiresAt)} · 授权代次{" "}
                        {run.authGeneration}
                    </p>
                )}
            {events.length > 3 && (
                <button
                    type="button"
                    aria-expanded={detail}
                    onClick={() => show(!detail)}
                >
                    {detail
                        ? "折叠历史"
                        : "查看全部 " + events.length + " 条进展"}
                </button>
            )}
            {(detail ? events : events.slice(-3)).map((e) => (
                <Event itemId={itemId} key={e.id} event={e} />
            ))}
        </div>
    );
}
type Control = {
    type: keyof typeof commands;
    action: ActionView;
    run: RunHistory;
};
function eligibleNodes(
    directory: ExecutionDirectory,
    item: ItemDetail,
    plan: ActionView["plan"],
) {
    if (!plan) return [];
    const cap = directory.capabilities.find(
        (c) =>
            !c.disabled &&
            c.definition.key === plan.capability.key &&
            c.definition.version === plan.capability.version,
    )?.definition;
    if (!cap) return [];
    return directory.nodes.filter(
        (n) =>
            n.projectId === item.projectId &&
            supports(n, plan.capability) &&
            cap.executors.includes(n.kind),
    );
}
function ControlDialog({
    recheck,
    control,
    directory,
    item,
    close,
    done,
}: {
    control: Control;
    directory: ExecutionDirectory;
    item: ItemDetail;
    close: () => void;
    done: (adopt: boolean) => Promise<void>;
    recheck: () => Promise<void>;
}) {
    const { type, action, run } = control;
    const [replacement, selectReplacement] = useState<NodeView>();
    const path = "/items/" + item.id + "/execution/runs/" + run.id;
    const available = eligibleNodes(directory, item, action.plan).filter(
        (n) => n.id !== run.nodeId,
    );
    const submit = useIntent(recheck);
    const adopt = type === "adopt";
    const decisionIds = adopt
        ? item.agreements.find((a) => a.id === item.agreementId)?.snapshot
              .decisionIds
        : undefined;
    const delivered = adopt
        ? run.events.find((e) => e.kind === "submit" && !e.isolated)?.payload
        : undefined;
    const hostedAnswer = type === "answer" && action.plan?.hosted;
    const question = hostedAnswer
        ? run.events.findLast((e) => e.kind === "ask" && !e.isolated)
        : undefined;
    const [invalidAnswer, warn] = useState(false);
    async function act(data: FormData) {
        if (type === "adopt")
            await submit(
                path + "/adopt",
                {
                    revision: item.revision,
                    implementations: decisionIds?.length
                        ? readEvidence(data, decisionIds)
                        : undefined,
                },
                receipt,
            );
        else {
            const reason = String(data.get("reason"));
            if (hostedAnswer && reason.trim() === "批准" && reason !== "批准") {
                warn(true);
                return;
            }
            warn(false);
            const target = action.plan?.method
                ? replacement
                : available.find((n) => n.id === data.get("node"));
            const command: Omit<RunCommand, "operationId"> = {
                type,
                revision: run.revision,
                reason: reason.trim(),
            };
            if (type === "reassign" && target) {
                command.nodeId = target.id;
                command.executor = target.kind;
            }
            if (type === "reconcile")
                command.result =
                    data.get("result") === "stopped" ? "stopped" : "review";
            await submit(path + "/commands", command, receipt);
        }
        await done(adopt);
    }
    return (
        <Dialog title={commands[type]} onClose={close}>
            <strong>
                {action.plan?.title ?? "受限行动"} · 尝试 {run.generation}
            </strong>
            {adopt && (
                <>
                    <p>
                        按当前交付约定生成新候选。还需逐项验证和签署，不会直接完成事项。
                    </p>
                    {run.events
                        .filter((e) => e.kind === "submit" && !e.isolated)
                        .map((e) => (
                            <Event itemId={item.id} key={e.id} event={e} />
                        ))}
                </>
            )}
            <Form
                submit={"确认" + commands[type]}
                onSubmit={act}
                danger={type === "takeback"}
            >
                {!!decisionIds?.length && (
                    <DecisionFields
                        ids={decisionIds}
                        decisions={decisionText(item)}
                        initial={
                            delivered && "implementations" in delivered
                                ? delivered.implementations
                                : undefined
                        }
                    />
                )}
                {type === "reassign" && action.plan?.method && (
                    <Replacement
                        item={item}
                        key={run.id + ":" + run.revision}
                        run={run}
                        select={selectReplacement}
                    />
                )}
                {type === "reassign" && !action.plan?.method && (
                    <label>
                        新执行身份
                        <select required name="node">
                            <option value="">请选择</option>
                            {available.map((n) => (
                                <option key={n.id} value={n.id}>
                                    {nodeLabel(n)}
                                </option>
                            ))}
                        </select>
                    </label>
                )}
                {type === "reconcile" && (
                    <label>
                        外部状态
                        <select name="result" required>
                            <option value="">请先核对外部记录</option>
                            <option value="stopped">
                                已停止，无未决副作用
                            </option>
                            {run.state !== "review" && (
                                <option value="review">
                                    已产生结果，需另行复核
                                </option>
                            )}
                        </select>
                    </label>
                )}
                {(type === "pause" || type === "takeback") && (
                    <p>
                        撤回执行资格，保留现有进展和补丁。已经发出的请求仍需核对。
                    </p>
                )}
                {(type === "reassign" || type === "retry") && (
                    <p>
                        将按原范围重新核权，创建新尝试。上次提交不能覆盖新工作。
                    </p>
                )}
                {hostedAnswer && (
                    <>
                        {question && (
                            <Event event={question} itemId={item.id} />
                        )}
                        <p>
                            文件写入只有精确答复「批准」才会放行。业务或越权问题的答复只留作记录；如需调整，请重新核对约定再委托。
                        </p>
                        {invalidAnswer && (
                            <Notice>
                                如需放行，请仅输入「批准」，不含空格或换行。
                            </Notice>
                        )}
                    </>
                )}
                {!adopt && (
                    <label>
                        {type === "answer"
                            ? "答复内容"
                            : type === "reconcile"
                              ? "核对依据"
                              : "操作理由"}
                        <textarea required maxLength={10000} name="reason" />
                    </label>
                )}
            </Form>
        </Dialog>
    );
}
function Action({
    action,
    directory,
    item,
    operate,
    refresh,
}: {
    refresh: () => void;
    action: ActionView;
    directory: ExecutionDirectory;
    item: ItemDetail;
    operate: (c: Control) => void;
}) {
    const { session } = useLogin();
    const owner = session.user.id === item.ownerId;
    const recheck = useIntent();
    const { plan, runs } = action;
    const studio = plan && parseStudioTask(plan);
    const run = runs[0];
    const shadow =
        plan?.shadow && run?.state === "submitted"
            ? run.events.findLast(
                  (e) => !e.isolated && "patch" in e.payload && e.payload.patch,
              )?.payload
            : undefined;
    const checkout = plan?.materials.find((m) => m.type === "git");
    const controls: Control["type"][] = [];
    if (run && owner) {
        if (run.state === "waiting" && !run.answered && !action.missing.length)
            controls.push("answer");
        if (["queued", "claimed", "running", "waiting"].includes(run.state))
            controls.push("pause", "takeback");
        if (run.state === "stopping" || run.state === "review")
            controls.push("reconcile");
        if (
            plan &&
            !plan.model &&
            !action.missing.length &&
            ["failed", "stopped"].includes(run.state) &&
            run.generation <= plan.limits.retries &&
            (!run.deadline || Date.parse(run.deadline) > Date.now())
        ) {
            const eligible = eligibleNodes(directory, item, plan);
            if (eligible.some((n) => n.id === run.nodeId))
                controls.push("retry");
            if (plan.method || eligible.some((n) => n.id !== run.nodeId))
                controls.push("reassign");
        }
    }
    if (
        run?.state === "submitted" &&
        action.state === "submitted" &&
        run.events.some((e) => e.kind === "submit" && !e.isolated) &&
        plan &&
        plan.revision === item.revision &&
        plan.agreementId === item.agreementId &&
        action.candidateId === item.candidateId &&
        !plan.shadow &&
        !action.missing.length &&
        session.user.id === item.assigneeId
    )
        controls.push("adopt");
    return (
        <section className="exec-action stack">
            <div className="row between wrap">
                <h3>{plan?.title ?? "受限行动"}</h3>
                {plan && (
                    <span className="meta">
                        L{plan.mode} {modes[plan.mode]}
                        {plan.method &&
                            ` · 方法 v${plan.method.version} · ${plan.method.id.slice(-8)} · ${plan.capability.key} v${plan.capability.version}`}
                        {plan.shadow ? " · 仅影子对照" : ""}
                    </span>
                )}
                {!run && (
                    <span className="meta">
                        {action.state === "waiting"
                            ? "等待前置行动、范围或预算"
                            : states[action.state]}
                    </span>
                )}
            </div>
            {studio && <StudioCommand id={action.id} />}
            {action.state === "waiting" &&
                owner &&
                plan &&
                !action.missing.length && (
                    <Form
                        submit="重新核对并排队"
                        onSubmit={async () => {
                            await recheck(
                                "/items/" +
                                    item.id +
                                    "/execution/actions/" +
                                    action.id +
                                    "/recheck",
                                {},
                                receipt,
                            );
                            refresh();
                        }}
                    />
                )}
            {action.missing.map((m) => (
                <Notice key={m}>{m}</Notice>
            ))}
            {plan && (
                <details>
                    <summary>
                        范围与停止条件 · {plan.materials.length} 份材料
                    </summary>
                    {studio ? (
                        <StudioSummary task={studio} />
                    ) : (
                        <p className="exec-text">{plan.task}</p>
                    )}
                    <p>停止条件：{plan.stop}</p>
                    <p className="meta">
                        {plan.capability.key} · v{plan.capability.version} ·
                        最长 {plan.limits.maxSeconds} 秒
                    </p>
                    {plan.hosted && (
                        <>
                            <p>
                                {plan.executor} ·{" "}
                                {plan.hosted.delivery === "patch"
                                    ? "只交补丁"
                                    : "申请推送分支并创建 PR"}{" "}
                                · 最多 {plan.limits.maxCalls} 次调用 ·
                                单次输出上限 {plan.hosted.maxOutputTokens} Token
                            </p>
                            <p>
                                额外只读：
                                {plan.hosted.readOnly.join("、") || "无"}
                            </p>
                        </>
                    )}
                    {plan.paths.allow.length > 0 && (
                        <p>
                            可改：{plan.paths.allow.join("、")}；禁止：
                            {plan.paths.deny.join("、") || "其余路径"}
                        </p>
                    )}
                    <p>
                        {plan.limits.budgetMicros === 0
                            ? "不允许付费"
                            : "已用 " +
                              action.usedMicros +
                              " · 剩余 " +
                              action.remainingMicros +
                              " 微单位"}
                    </p>
                </details>
            )}
            {run && (
                <Attempt itemId={item.id} run={run} directory={directory} />
            )}
            {plan?.hosted &&
                run &&
                ["queued", "claimed", "running", "waiting"].includes(
                    run.state,
                ) && (
                    <p className="meta">
                        {plan.executor} · 刷新进展查看提问和检查点。
                        {plan.mode < 3
                            ? "逐个确认文件写入。"
                            : "按规则自检；每次修正需重新审批。"}
                        请在「动作审批」中核对模型授权，合计最多调用{" "}
                        {plan.limits.maxCalls} 次。
                        {plan.hosted.delivery === "pull_request" &&
                            "推送分支和创建 PR 须分别审批。"}
                    </p>
                )}
            {shadow && "patch" in shadow && shadow.patch && checkout && (
                <Shadow
                    itemId={item.id}
                    checkoutId={checkout.id}
                    patch={shadow.patch}
                />
            )}
            {controls.length > 0 && (
                <div className="row wrap">
                    {controls.map((type) => (
                        <button
                            key={type}
                            className={
                                type === "answer" || type === "adopt"
                                    ? "primary"
                                    : ""
                            }
                            onClick={() => operate({ type, action, run })}
                        >
                            {commands[type]}
                        </button>
                    ))}
                </div>
            )}
            {runs.length > 1 && (
                <details>
                    <summary>此前 {runs.length - 1} 次尝试</summary>
                    {runs.slice(1).map((r) => (
                        <Attempt
                            itemId={item.id}
                            key={r.id}
                            run={r}
                            directory={directory}
                        />
                    ))}
                </details>
            )}
        </section>
    );
}
function History({
    item,
    place,
    onChanged,
    onDenied,
    onRunChanged,
    checkoutVersion,
    members,
}: Props) {
    const { session } = useLogin();
    const scope = planningScope(place.workspace);
    const overview = useRead(
        "/items/" + item.id + "/execution",
        executionOverview,
        scope + item.revision + ":" + checkoutVersion,
        (reason) => {
            if (reason instanceof ApiError && reason.status === 404) onDenied();
        },
    );
    const directory = useRead(
        "/workspaces/" + item.workspaceId + "/execution",
        executionDirectory,
        scope,
    );
    const [control, operate] = useState<Control>();
    const [creating, create] = useState(false);
    const agreement = item.agreements.find(
        (a) => a.id === item.agreementId && a.status === "active",
    );
    const ready =
        !!agreement &&
        !deliveryBlock(item, agreement, members) &&
        ["pending", "working"].includes(item.status);
    const [refreshError, setRefreshError] = useState("");
    async function refreshItem() {
        try {
            await onChanged();
            setRefreshError("");
        } catch (reason) {
            setRefreshError(message(reason));
        }
    }
    function refresh() {
        overview.reload();
        directory.reload();
    }
    return (
        <div className="stack execution-pane">
            {refreshError && (
                <Notice>
                    已采纳，事项未刷新：{refreshError}{" "}
                    <button onClick={() => void refreshItem()}>
                        重新读取事项
                    </button>
                </Notice>
            )}
            <ReadResult load={overview}>
                {(value) => (
                    <ReadResult load={directory}>
                        {(data) => (
                            <>
                                <div className="row wrap between">
                                    <span className="meta">
                                        {value.actions.length} 项行动 ·{" "}
                                        {agreement
                                            ? "交付约定 A" + agreement.version
                                            : "尚未固定交付约定"}
                                    </span>
                                    <div className="row wrap">
                                        <button onClick={refresh}>
                                            <RefreshCw />
                                            刷新进展
                                        </button>
                                        {ready &&
                                            item.ownerId === session.user.id &&
                                            value.itemRevision ===
                                                item.revision && (
                                                <>
                                                    <button
                                                        className="primary"
                                                        onClick={() =>
                                                            create(true)
                                                        }
                                                    >
                                                        新建行动
                                                    </button>

                                                    <StudioEditor
                                                        key={
                                                            item.id +
                                                            ":" +
                                                            item.revision
                                                        }
                                                        item={item}
                                                        agreement={agreement!}
                                                        members={members}
                                                        directory={data}
                                                        recheck={onChanged}
                                                        done={() => {
                                                            refresh();
                                                            onRunChanged();
                                                        }}
                                                    />
                                                    <HostedAction
                                                        key={checkoutVersion}
                                                        item={item}
                                                        directory={data}
                                                        recheck={onChanged}
                                                        done={() => {
                                                            refresh();
                                                            onRunChanged();
                                                        }}
                                                    />
                                                </>
                                            )}
                                    </div>
                                </div>
                                {value.itemRevision !== item.revision && (
                                    <Notice>
                                        事项已更新，请刷新事项后核对执行依据。
                                    </Notice>
                                )}
                                {value.itemRevision === item.revision && (
                                    <Methods
                                        item={item}
                                        actions={value.actions}
                                        ready={ready}
                                        recheck={onChanged}
                                        refresh={() => {
                                            refresh();
                                            onRunChanged();
                                        }}
                                    />
                                )}
                                {!value.actions.length && (
                                    <p className="muted">
                                        {ready
                                            ? "交给已登记的执行身份，按检查点跟进并随时接回。"
                                            : "固定约定并指派执行人后，可以交出一部分工作。"}
                                    </p>
                                )}
                                {value.actions.map((a) => (
                                    <Action
                                        key={a.id}
                                        action={a}
                                        directory={data}
                                        item={item}
                                        operate={operate}
                                        refresh={refresh}
                                    />
                                ))}
                                {value.handoffs.length > 0 && (
                                    <details>
                                        <summary>
                                            交接记录 · {value.handoffs.length}
                                        </summary>
                                        {value.handoffs.map((h) => (
                                            <div
                                                key={h.id}
                                                className="exec-event"
                                            >
                                                <strong>{h.progress}</strong>
                                                {h.blockers && (
                                                    <p>阻塞：{h.blockers}</p>
                                                )}
                                                <p>下一步：{h.next}</p>
                                            </div>
                                        ))}
                                    </details>
                                )}
                                {creating && (
                                    <PlanAction
                                        recheck={onChanged}
                                        item={item}
                                        directory={data}
                                        actions={value.actions}
                                        close={() => create(false)}
                                        done={() => {
                                            create(false);
                                            refresh();
                                        }}
                                    />
                                )}
                                {control && (
                                    <ControlDialog
                                        recheck={onChanged}
                                        item={item}
                                        control={control}
                                        directory={data}
                                        close={() => operate(undefined)}
                                        done={async (adopt) => {
                                            operate(undefined);
                                            refresh();
                                            onRunChanged();
                                            if (adopt) await refreshItem();
                                        }}
                                    />
                                )}
                            </>
                        )}
                    </ReadResult>
                )}
            </ReadResult>
        </div>
    );
}
export function ExecutionPanel(props: Props) {
    const [open, show] = useState(false);
    if (props.item.kind !== "standard") return null;
    return (
        <details
            className="section"
            onToggle={(e) => {
                if (e.target === e.currentTarget) show(e.currentTarget.open);
            }}
        >
            <summary id={"execution-" + props.item.id}>
                <Waypoints /> 行动与运行
            </summary>
            {open && (
                <History
                    key={planningScope(props.place.workspace)}
                    {...props}
                />
            )}
        </details>
    );
}

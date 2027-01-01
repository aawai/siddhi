import { useState, useEffect } from "react";
import { message } from "../api.ts";
import type {
    ActionView,
    RunHistory,
    NodeView,
} from "../../../shared/execution.ts";
import {
    methodDirectory,
    methodChannel,
    modelMaintenance,
    type Method,
    type MethodDirectory,
    type Recommendation,
} from "../../../shared/methods.ts";
import { receipt, type ItemDetail } from "../../../shared/items.ts";
import { useLogin } from "../identity/session.tsx";
import { ReadResult, useRead } from "../planning/read.tsx";
import { Form, Notice } from "../ui.tsx";
import { useIntent } from "../operations.ts";
import { HostedAction } from "../execution/hosted.tsx";
import { PlanAction } from "../execution/plan.tsx";
import { nodeLabel } from "../execution/node.ts";
import { MethodDraft, MethodFeedback } from "./forms.tsx";

type Props = {
    item: ItemDetail;
    actions: ActionView[];
    ready: boolean;
    recheck: () => Promise<void>;
    refresh: () => void;
};
function quality(choice: Recommendation) {
    const { useful, rework, failed, settledMicros, settlements } = choice;
    return (
        (useful + rework + failed
            ? `有用 ${useful} · 返工 ${rework} · 执行失败 ${failed}`
            : "质量未采样") +
        " · " +
        (settledMicros === null
            ? "尚无结算记录"
            : `${settlements} 笔实付共 ${settledMicros} 微单位`)
    );
}
export function Replacement({
    item,
    run,
    select,
}: {
    item: ItemDetail;
    run: RunHistory;
    select: (node?: NodeView) => void;
}) {
    const { api } = useLogin();
    const [result, setResult] = useState<MethodDirectory>();
    const [error, setError] = useState("");
    useEffect(() => {
        const ctrl = new AbortController();
        void api
            .post(
                "/items/" + item.id + "/execution/methods/replacements",
                { runId: run.id, revision: run.revision },
                methodDirectory,
                undefined,
                AbortSignal.any([ctrl.signal, AbortSignal.timeout(15000)]),
            )
            .then(
                (data) => {
                    if (!ctrl.signal.aborted) setResult(data);
                },
                (reason) => {
                    if (!ctrl.signal.aborted) setError(message(reason));
                },
            );
        return () => ctrl.abort();
    }, [api, item.id, run.id, run.revision]);
    const method = result?.methods[0];
    const nodes = result?.directory.nodes;
    const choices = method?.candidates.filter((c) => !c.reason);
    return (
        <>
            {error ? (
                <Notice>{error}</Notice>
            ) : (
                <p role="status">
                    {method?.reason ??
                        (!result
                            ? "正在核对可改派身份、原行动余额与调用次数…"
                            : "沿用原行动的剩余额度与截止时间。新尝试必须重新授权。")}
                </p>
            )}
            <label>
                新执行身份
                <select
                    required
                    name="node"
                    onChange={(e) =>
                        select(nodes?.find((n) => n.id === e.target.value))
                    }
                >
                    <option value="">
                        {choices?.length
                            ? "请选择在线身份"
                            : "没有符合条件的在线身份"}
                    </option>
                    {choices?.map((c) => (
                        <option value={c.nodeId!} key={c.nodeId}>
                            {nodeLabel(nodes!.find((n) => n.id === c.nodeId)!)}{" "}
                            · {quality(c)}
                        </option>
                    ))}
                </select>
            </label>
            {method?.candidates
                .filter((c) => c.reason)
                .map((c) => (
                    <p key={c.nodeId}>
                        {nodes?.find((n) => n.id === c.nodeId)?.name}：
                        {c.reason}
                    </p>
                ))}
        </>
    );
}
function Catalog({
    item,
    actions,
    ready,
    recheck,
    refresh,
    value,
    path,
    reload,
    done,
}: Props & {
    value: MethodDirectory;
    path: string;
    reload: () => void;
    done: (message: string) => void;
}) {
    const { session } = useLogin();
    const owner = session.user.id === item.ownerId;
    const submit = useIntent(recheck);
    const [chosen, choose] = useState("");
    const [draft, setDraft] = useState<"new" | Method>();
    const [nodeId, selectNode] = useState<string>();
    const { methods, canApprove, directory, members } = value;
    const method = methods.find((m) => m.id === chosen) ?? methods[0];
    const cap = directory.capabilities.find(
        (c) => c.id === method?.capabilityId,
    )?.definition;
    const candidates = method?.candidates ?? [];
    const channel = cap && methodChannel(cap);
    const blocked = actions.some((a) =>
        ["stopping", "review"].includes(a.state),
    );
    const dispatch = ready && owner && !blocked;
    return (
        <div className="stack">
            <div className="row wrap">
                <button type="button" onClick={() => setDraft("new")}>
                    新建团队方法
                </button>
                <button type="button" onClick={reload}>
                    刷新推荐
                </button>
            </div>
            {!method ? (
                <p>
                    把团队文档中的做法写成步骤，绑定具体能力版本。空间负责人核准后才能用于行动。
                </p>
            ) : (
                <>
                    <label>
                        方法与版本
                        <select
                            value={method.id}
                            onChange={(e) => choose(e.target.value)}
                        >
                            {methods.map((m) => (
                                <option key={m.id} value={m.id}>
                                    {m.title} · 方法 v{m.version} ·{" "}
                                    {m.reason ?? "已核准"}
                                </option>
                            ))}
                        </select>
                    </label>
                    <div className="exec-event" key={method.id}>
                        <strong>{method.scope}</strong>
                        <p className="exec-text">{method.instructions}</p>
                        <p>
                            来源：
                            <a href={"/documents/" + method.documentId}>
                                {method.title}
                            </a>{" "}
                            · 修订 {method.sourceRevision}（链接打开当前文档）
                        </p>
                        <p>
                            维护人：{method.maintainer.handle} · 贡献者：
                            {method.contributors
                                .map((c) => c.handle)
                                .join("、") || "未登记"}{" "}
                            ·{" "}
                            {method.approvedBy
                                ? "核准人：" + method.approvedBy.handle
                                : "尚未核准"}
                        </p>
                        {cap && (
                            <>
                                <p>
                                    {cap.name} · {cap.key} v{cap.version} ·{" "}
                                    {cap.metering === "free"
                                        ? "明确免费"
                                        : cap.permissions.includes("model")
                                          ? "按可用模型核价"
                                          : `单次估价 ${cap.estimateMicros} 微单位，最多 ${cap.limits.budgetMicros} 微单位`}
                                </p>
                                <p>核验：{cap.verification}</p>
                                {channel === "model" &&
                                    method.reason !== modelMaintenance && (
                                        <Notice>{modelMaintenance}</Notice>
                                    )}
                                {cap.permissions.includes("tool") && (
                                    <Notice>
                                        尚未接入受控工具适配器。能力声明只供维护，不能通过普通节点派发。
                                    </Notice>
                                )}
                                {!!cap.prerequisites.length && (
                                    <p>前提：{cap.prerequisites.join("；")}</p>
                                )}
                            </>
                        )}
                        {method.reason && <p role="status">{method.reason}</p>}
                        {method.latest &&
                            (canApprove ||
                                method.maintainer.id === session.user.id) && (
                                <div>
                                    <button
                                        type="button"
                                        onClick={() => setDraft(method)}
                                    >
                                        提交新版
                                    </button>
                                </div>
                            )}
                        {method.approvable && cap && (
                            <Form
                                submit={"核准方法 v" + method.version}
                                onSubmit={async () => {
                                    await submit(
                                        path + "/approve",
                                        {
                                            methodId: method.id,
                                            version: method.version,
                                        },
                                        receipt,
                                    );
                                    // Re-read the overview too when this approval retires a
                                    // displayed action or one of its prerequisites.
                                    if (
                                        actions.some(
                                            (a) =>
                                                a.plan?.method &&
                                                methods.some(
                                                    (m) =>
                                                        m.id ===
                                                            a.plan?.method
                                                                ?.id &&
                                                        m.documentId ===
                                                            method.documentId,
                                                ),
                                        )
                                    ) {
                                        refresh();
                                        return;
                                    }
                                    done(
                                        "已核准方法 v" +
                                            method.version +
                                            "，尚未派发。",
                                    );
                                }}
                            >
                                <p>
                                    核准只确认此方法及能力版本。旧版不能再继续或重新派发，运行中的行动仍须接回核对。
                                </p>
                            </Form>
                        )}
                    </div>
                    {channel === "model" &&
                        candidates
                            .filter(
                                (c) =>
                                    c.useful ||
                                    c.failed ||
                                    c.rework ||
                                    c.settlements,
                            )
                            .map((c) => (
                                <p key={c.executor}>
                                    历史尝试 · {c.executor} · {quality(c)}
                                </p>
                            ))}
                    {!method.reason && cap && (
                        <>
                            <h3>选择执行者</h3>
                            <p>
                                人工处理：
                                {members.find((m) => m.id === item.assigneeId)
                                    ?.handle ?? "请先在交付约定中指派执行人"}
                                。按上述步骤处理，无需调用模型。换人前先接回行动，再更新约定和指派。
                            </p>
                            {blocked && (
                                <Notice>
                                    有未确认停止的尝试，请先在下方核对外部状态和费用。
                                </Notice>
                            )}
                            {!candidates.length && (
                                <p>
                                    当前范围没有匹配的执行身份。可在空间设置登记。
                                </p>
                            )}
                            {!!candidates.length && (
                                <p className="meta">
                                    先排除不可用身份，优先失败和返工少、有用反馈多、每笔实付低的执行者。仅统计本方法版本可见的正式尝试，交回不等于通过。
                                </p>
                            )}
                            {candidates.map((candidate, index) => {
                                const node = directory.nodes.find(
                                    (n) => n.id === candidate.nodeId,
                                );
                                if (!candidate.nodeId)
                                    return (
                                        <p key={candidate.executor}>
                                            {candidate.executor} ·{" "}
                                            {quality(candidate)} ·{" "}
                                            {candidate.reason}
                                        </p>
                                    );
                                if (!node) return null;
                                return (
                                    <div className="exec-event" key={node.id}>
                                        <strong>
                                            {candidate.reason
                                                ? "不推荐"
                                                : index === 0
                                                  ? "优先考虑"
                                                  : "可选"}{" "}
                                            · {nodeLabel(node)}
                                        </strong>
                                        <p>
                                            {candidate.reason ??
                                                "近 90 秒已拉取此能力，凭据有效"}{" "}
                                            · {quality(candidate)}
                                        </p>
                                        {dispatch && !candidate.reason && (
                                            <div>
                                                <button
                                                    type="button"
                                                    onClick={() =>
                                                        selectNode(node.id)
                                                    }
                                                >
                                                    选择 {node.name} 并核对范围
                                                </button>
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                            {dispatch && channel === "hosted" && (
                                <HostedAction
                                    key={method.id}
                                    method={method}
                                    item={item}
                                    directory={directory}
                                    recheck={recheck}
                                    done={refresh}
                                />
                            )}
                            {!ready && (
                                <p>
                                    固定约定并完成指派后，事项负责人可选择执行身份。推荐不会自动派发。
                                </p>
                            )}
                        </>
                    )}
                    {method.feedback.map((f) => (
                        <p className="exec-event" key={f.runId}>
                            {f.actor.handle} ·{" "}
                            {f.verdict === "useful" ? "有用" : "返工"} · 尝试{" "}
                            {f.runId.slice(-8)}：{f.evidence}
                        </p>
                    ))}
                    {owner && (
                        <MethodFeedback
                            method={method}
                            actions={actions}
                            path={path}
                            recheck={recheck}
                            done={done}
                        />
                    )}
                    {nodeId && (
                        <PlanAction
                            item={item}
                            directory={directory}
                            actions={actions}
                            recheck={recheck}
                            selection={{ method, nodeId }}
                            close={() => selectNode(undefined)}
                            done={refresh}
                        />
                    )}
                </>
            )}
            {draft && (
                <MethodDraft
                    item={item}
                    members={members}
                    methods={methods}
                    previous={draft === "new" ? undefined : draft}
                    directory={directory}
                    path={path}
                    recheck={recheck}
                    done={done}
                    close={() => setDraft(undefined)}
                />
            )}
        </div>
    );
}
function Load(props: Props) {
    const path = "/items/" + props.item.id + "/execution/methods";
    const data = useRead(
        path,
        methodDirectory,
        props.item.id + ":" + props.item.revision,
    );
    const [notice, show] = useState("");
    return (
        <>
            {notice && <p role="status">{notice}</p>}
            <ReadResult load={data}>
                {(value) => (
                    <Catalog
                        {...props}
                        value={value}
                        path={path}
                        reload={data.reload}
                        done={(message) => {
                            show(message);
                            data.reload();
                        }}
                    />
                )}
            </ReadResult>
        </>
    );
}
export function Methods(props: Props) {
    const [open, show] = useState(false);
    if (props.item.private) return null;
    return (
        <details
            onToggle={(e) => {
                if (e.currentTarget === e.target) show(e.currentTarget.open);
            }}
        >
            <summary>团队方法与执行推荐</summary>
            {open && <Load {...props} />}
        </details>
    );
}

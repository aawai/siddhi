import { useEffect, useState, useMemo } from "react";
import { approvalList, type Approval } from "../../../shared/approvals.ts";
import { receipt } from "../../../shared/items.ts";
import { ApiError, message } from "../api.ts";
import { useLogin } from "../identity/session.tsx";
import { useIntent } from "../operations.ts";
import { ReadResult, useRead } from "../planning/read.tsx";
import { when } from "../resource.tsx";
import { Form, Notice } from "../ui.tsx";

const actions = {
    push: "推送分支",
    pull_request: "创建 PR",
    model: "调用模型",
    paid_tool: "调用付费工具",
    merge: "合并",
    deploy: "部署",
    publish: "发布",
};
const states = {
    pending: "待审批",
    approved: "已批准 · 尚未使用",
    denied: "已拒绝",
    consumed: "已使用",
    expired: "已过期",
    stale: "授权已失效",
};

type Decision = { decision: string; reason: string };
function Entry({
    entry,
    draft,
    change,
    canDecide,
    path,
    refresh,
}: {
    entry: Approval;
    draft: Decision;
    change: (next: Decision) => void;
    canDecide: boolean;
    path: string;
    refresh: (error?: string) => void;
}) {
    const submit = useIntent();
    const { bounds, state } = entry;
    const [expired, setExpired] = useState(false);
    useEffect(() => {
        if (state !== "pending" && state !== "approved") return;
        const delay = Date.parse(bounds.expiresAt) - Date.now();
        if (delay > 2_147_483_647) return;
        const timer = setTimeout(() => setExpired(true), Math.max(0, delay));
        return () => clearTimeout(timer);
    }, [bounds.expiresAt, state]);
    return (
        <article className="exec-event">
            <div className="row wrap between">
                <strong>{actions[bounds.action]}</strong>
                <span>{states[expired ? "expired" : state]}</span>
            </div>
            <p className="exec-text">{entry.description}</p>
            <p>
                目标：<bdi>{bounds.target}</bdi>
            </p>
            <p className="meta">
                上限 {bounds.maxMicros} 微单位 · 有效至{" "}
                <time dateTime={bounds.expiresAt}>
                    {new Date(bounds.expiresAt).toLocaleString()}
                </time>
            </p>
            <details>
                <summary>核对版本与参数</summary>
                <p>输入版本：{bounds.version}</p>
                <p>参数摘要：{bounds.params}</p>
                <p>约定：{bounds.agreementId}</p>
                <p>行动：{bounds.actionId}</p>
                <p>运行：{bounds.runId}</p>
                <p>
                    租约代次 {bounds.generation} · 授权代次{" "}
                    {bounds.authGeneration}
                </p>
                <p>
                    申请：{when(entry.createdAt)} · {entry.actorId}
                </p>
                {entry.decidedAt && (
                    <p>
                        决定：{when(entry.decidedAt)} · {entry.decidedBy}
                    </p>
                )}
                {entry.consumedAt && <p>使用：{when(entry.consumedAt)}</p>}
            </details>
            {entry.reason && (
                <p className="exec-text">审批意见：{entry.reason}</p>
            )}
            {canDecide && !expired && state === "pending" && (
                <Form
                    submit="确认审批决定"
                    onSubmit={async (form) => {
                        try {
                            await submit(
                                path + "/decisions",
                                {
                                    approvalId: entry.id,
                                    bounds,
                                    allow: form.get("decision") === "allow",
                                    reason: form.get("reason"),
                                },
                                receipt,
                            );
                            refresh();
                        } catch (error) {
                            if (
                                !(error instanceof ApiError) ||
                                ![403, 404, 409, 422].includes(error.status)
                            )
                                throw error;
                            refresh(message(error));
                        }
                    }}
                >
                    <label>
                        审批决定
                        <select
                            name="decision"
                            required
                            value={draft.decision}
                            onChange={(event) =>
                                change({
                                    ...draft,
                                    decision: event.target.value,
                                })
                            }
                        >
                            <option value="" disabled>
                                请选择
                            </option>
                            <option value="allow">
                                {bounds.action === "model"
                                    ? "按上述范围批准模型授权"
                                    : "仅批准本次" + actions[bounds.action]}
                            </option>
                            <option value="deny">拒绝</option>
                        </select>
                    </label>
                    <label>
                        审批意见
                        <textarea
                            name="reason"
                            value={draft.reason}
                            onChange={(event) =>
                                change({ ...draft, reason: event.target.value })
                            }
                            required
                            maxLength={2000}
                            rows={2}
                        />
                    </label>
                </Form>
            )}
        </article>
    );
}

export function Approvals({
    itemId,
    version,
}: {
    itemId: string;
    version: string;
}) {
    const { api } = useLogin();
    const path = `/items/${itemId}/approvals`;
    const scope = useMemo(() => ({ api, version }), [api, version]);
    const load = useRead(path, approvalList, scope);
    // The result list is replaced on every authorization check. Keep notes
    // by immutable request ID only while that request remains actionable.
    const [drafts, setDrafts] = useState<Record<string, Decision>>({});
    useEffect(() => {
        const result = load.value;
        if (!result) return;
        setDrafts((previous) => {
            const keys = Object.keys(previous);
            if (!keys.length) return previous;
            const active = new Set(
                result.canDecide
                    ? result.approvals
                          .filter((entry) => entry.state === "pending")
                          .map((entry) => entry.id)
                    : [],
            );
            if (keys.every((key) => active.has(key))) return previous;
            return Object.fromEntries(
                keys
                    .filter((key) => active.has(key))
                    .map((key) => [key, previous[key]]),
            );
        });
    }, [load.value]);
    const [notice, setNotice] = useState("");
    function refresh(error = "") {
        setNotice(error);
        load.reload();
    }
    return (
        <section className="execution-pane stack" aria-label="动作审批">
            <div className="row wrap between">
                <h3>动作审批</h3>
                <button type="button" onClick={() => refresh()}>
                    刷新审批
                </button>
            </div>
            {notice && <Notice>{notice}</Notice>}
            <ReadResult load={load}>
                {({ approvals, canDecide }) => {
                    const pending = approvals.filter(
                        (a) => a.state === "pending",
                    );
                    const history = approvals.filter(
                        (a) => a.state !== "pending",
                    );
                    const entry = (value: Approval) => (
                        <Entry
                            key={value.id}
                            entry={value}
                            draft={
                                drafts[value.id] ?? { decision: "", reason: "" }
                            }
                            change={(next) =>
                                setDrafts((prev) => ({
                                    ...prev,
                                    [value.id]: next,
                                }))
                            }
                            canDecide={canDecide}
                            path={path}
                            refresh={refresh}
                        />
                    );
                    return (
                        <>
                            {pending.length ? (
                                pending.map(entry)
                            ) : (
                                <p className="meta">暂无待审批动作</p>
                            )}
                            {!!history.length && (
                                <details>
                                    <summary>
                                        审批记录（{history.length}）
                                    </summary>
                                    <div className="stack">
                                        {history.map(entry)}
                                    </div>
                                </details>
                            )}
                        </>
                    );
                }}
            </ReadResult>
        </section>
    );
}

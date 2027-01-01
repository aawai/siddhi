import { useState, useEffect } from "react";
import { Link } from "@tanstack/react-router";
import { z } from "zod";
import {
    clauseOptions,
    impactReport,
    type ClauseImpact,
    type ClauseOption,
    type ImpactReport,
} from "../../../shared/clauses.ts";
import {
    documentSummary,
    documentDetail,
    type DocumentSummary,
    type DocumentDetail,
} from "../../../shared/documents.ts";
import { plainText } from "../../../shared/plain.ts";
import { receipt, type ItemDetail } from "../../../shared/items.ts";
import { useLogin } from "../identity/session.tsx";
import { ApiError, message } from "../api.ts";
import { Form, Notice } from "../ui.tsx";
import { when, type Place } from "../resource.tsx";
import { ConditionPanel } from "../reviews/conditions.tsx";
import "./panel.css";

type PickerProps = {
    item: ItemDetail;
    value: string[];
    onChange: (ids: string[]) => void;
};
export function ClausePicker(props: PickerProps) {
    const [open, setOpen] = useState(false);
    return (
        <details
            className="clause-panel"
            onToggle={(e) => {
                if (e.target === e.currentTarget) setOpen(e.currentTarget.open);
            }}
        >
            <summary>
                关联条款
                {props.value.length ? `（已选 ${props.value.length}）` : ""}
            </summary>
            {open && <Picker {...props} />}
        </details>
    );
}
function Picker({ item, value, onChange }: PickerProps) {
    const { api, session } = useLogin();
    const path = `/items/${item.id}/clauses`;
    const [options, setOptions] = useState<ClauseOption[]>();
    const [docs, setDocs] = useState<DocumentSummary[]>([]);
    const [selected, setSelected] = useState("");
    const [doc, setDoc] = useState<DocumentDetail>();
    const [block, setBlock] = useState("");
    const [error, setError] = useState("");
    const [busy, setBusy] = useState(false);
    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        Promise.all([
            api.get(path, clauseOptions, signal),
            api.get(
                `/workspaces/${item.workspaceId}/documents`,
                z.array(documentSummary),
                signal,
            ),
        ])
            .then(([list, documents]) => {
                if (!signal.aborted) {
                    setOptions(list);
                    setDocs(documents);
                }
            })
            .catch((e) => {
                if (!signal.aborted) setError(message(e));
            });
        return () => controller.abort();
    }, [api, path, item.workspaceId]);
    useEffect(() => {
        if (!selected) return;
        const controller = new AbortController();
        const { signal } = controller;
        api.get("/documents/" + selected, documentDetail, signal)
            .then((result) => {
                if (!signal.aborted) setDoc(result);
            })
            .catch((e) => {
                if (!signal.aborted) setError(message(e));
            });
        return () => controller.abort();
    }, [api, selected]);
    async function nominate() {
        if (!doc || !block || busy) return;
        setBusy(true);
        setError("");
        try {
            const source = {
                documentId: doc.id,
                revision: doc.revision,
                blockId: block,
            };
            const { id } = await api.post(
                path,
                {
                    ...source,
                    itemRevision: item.revision,
                    operationId: crypto.randomUUID(),
                },
                receipt,
            );
            const body = plainText(
                doc.body.content.find((b) => b.attrs.blockId === block)!,
            );
            setOptions((old) => [
                {
                    ...source,
                    id,
                    title: doc.title,
                    body,
                    deciderId: item.ownerId,
                },
                ...(old ?? []),
            ]);
            onChange([...value, id]);
            setBlock("");
        } catch (e) {
            setError(message(e));
            setDoc(undefined);
            setSelected("");
            setBlock("");
        } finally {
            setBusy(false);
        }
    }
    const members = session.workspaces.find(
        (w) => w.id === item.workspaceId,
    )?.members;
    const visible = value.filter((id) => options?.some((o) => o.id === id));
    return (
        <div className="stack" aria-busy={busy}>
            {error && <Notice>{error}</Notice>}
            {options && (
                <>
                    {visible.length !== value.length && (
                        <div>
                            原条款已过期或受限。
                            <button
                                type="button"
                                disabled={busy}
                                onClick={() => onChange(visible)}
                            >
                                移除不可用条款
                            </button>
                        </div>
                    )}
                    {options.length ? (
                        <div className="clause-list">
                            {options.map((o) => (
                                <label key={o.id}>
                                    <input
                                        type="checkbox"
                                        disabled={busy}
                                        checked={value.includes(o.id)}
                                        onChange={(e) =>
                                            onChange(
                                                e.target.checked
                                                    ? [...value, o.id]
                                                    : value.filter(
                                                          (id) => id !== o.id,
                                                      ),
                                            )
                                        }
                                    />
                                    <span>
                                        {o.title} · 修订 {o.revision} · 决策人{" "}
                                        {members?.find(
                                            (m) => m.id === o.deciderId,
                                        )?.handle ?? "原成员"}
                                        <br />
                                        {o.body}
                                    </span>
                                </label>
                            ))}
                        </div>
                    ) : (
                        <p>暂无可复用的条款。</p>
                    )}
                    <label>
                        从文档提名
                        <select
                            disabled={busy}
                            value={selected}
                            onChange={(e) => {
                                setError("");
                                setSelected(e.target.value);
                                setDoc(undefined);
                                setBlock("");
                            }}
                        >
                            <option value="">选择文档</option>
                            {docs.map((d) => (
                                <option key={d.id} value={d.id}>
                                    {d.title} · 修订 {d.revision}
                                </option>
                            ))}
                        </select>
                    </label>
                    {doc && (
                        <>
                            <label>
                                原文块 · 修订 {doc.revision}
                                <select
                                    value={block}
                                    disabled={busy}
                                    onChange={(e) => setBlock(e.target.value)}
                                >
                                    <option value="">选择原文块</option>
                                    {doc.body.content.map((node, index) => {
                                        const body = plainText(node);
                                        return body.trim() ? (
                                            <option
                                                key={node.attrs.blockId}
                                                value={node.attrs.blockId}
                                            >
                                                {index + 1}. {body.slice(0, 90)}
                                            </option>
                                        ) : null;
                                    })}
                                </select>
                            </label>
                            {block && (
                                <p className="clause-original">
                                    {plainText(
                                        doc.body.content.find(
                                            (n) => n.attrs.blockId === block,
                                        )!,
                                    )}
                                </p>
                            )}
                            <p>
                                提名后由你负责条款决策。其他有原文权限的成员可在约定中复用。
                            </p>
                            <button
                                disabled={busy || !block}
                                type="button"
                                onClick={nominate}
                            >
                                {busy ? "正在提名…" : "提名并选中"}
                            </button>
                        </>
                    )}
                </>
            )}
        </div>
    );
}

const status = {
    current: "依据未变",
    format: "正文与依据未变",
    approved: "已确认无实质影响",
    review: "需复核",
    revise: "须修订约定",
    removed: "原文块已移除，须修订约定",
};
type PanelProps = {
    item: ItemDetail;
    place: Place;
    onChanged: () => Promise<void>;
};
export function ImpactPanel(props: PanelProps) {
    const [open, setOpen] = useState(false);
    return (
        <>
            <ConditionPanel {...props} />
            <details
                className="clause-panel"
                onToggle={(e) => {
                    if (e.currentTarget === e.target)
                        setOpen(e.currentTarget.open);
                }}
            >
                <summary>条款与影响</summary>
                {open && <Report key={props.item.revision} {...props} />}
            </details>
        </>
    );
}
function Report({ item, place, onChanged }: PanelProps) {
    const { api } = useLogin();
    const path = `/items/${item.id}/clauses`;
    const [data, setData] = useState<ImpactReport>();
    const [error, setError] = useState("");
    const [reload, setReload] = useState(0);
    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        api.get(path + "/impact", impactReport, signal)
            .then((value) => {
                if (!signal.aborted) setData(value);
            })
            .catch((e) => {
                if (!signal.aborted) setError(message(e));
            });
        return () => controller.abort();
    }, [api, path, reload]);
    function refresh() {
        setError("");
        setData(undefined);
        setReload((n) => n + 1);
    }
    function person(id: string) {
        return (
            place.workspace.members.find((m) => m.id === id)?.handle ?? "原成员"
        );
    }
    async function review(link: ClauseImpact, form: FormData) {
        const {
            requestId,
            agreementId,
            conditionId,
            clauseId,
            revision,
            newRevision,
        } = link;
        const action = requestId
            ? { requestId, approved: form.get("verdict") === "approve" }
            : {
                  itemId: item.id,
                  agreementId,
                  conditionId,
                  clauseId,
                  oldRevision: revision,
                  newRevision,
              };
        try {
            await api.post(
                path + (requestId ? "/decisions" : "/requests"),
                {
                    ...action,
                    reason: form.get("reason"),
                    operationId: crypto.randomUUID(),
                },
                receipt,
            );
        } catch (e) {
            if (e instanceof ApiError && e.status === 404) refresh();
            throw e;
        }
        refresh();
        await onChanged();
    }
    return (
        <div className="stack">
            <button type="button" onClick={refresh}>
                重新核对条款
            </button>
            {error ? (
                <Notice>{error}</Notice>
            ) : !data ? (
                <p role="status">正在核对原文…</p>
            ) : null}
            {data?.restricted && <Notice>受限来源</Notice>}
            {data && !data.links.length && !data.restricted && (
                <p>尚未关联条款。起草约定时，可为每条条件选择原文。</p>
            )}
            {data?.links.map((link) => {
                const { agreementId, conditionId, clauseId, state } = link;
                const agreement = item.agreements.find(
                    (a) => a.id === agreementId,
                );
                if (!agreement) return null;
                const ac =
                    agreement.conditions.findIndex(
                        (c) => c.id === conditionId,
                    ) + 1;
                const evidence = item.evidence.filter((e) =>
                    link.evidenceIds.includes(e.id),
                );
                const affected =
                    state === "review" ||
                    state === "revise" ||
                    state === "removed";
                return (
                    <section
                        className="stack"
                        key={`${agreementId}/${conditionId}/${clauseId}`}
                    >
                        <strong>
                            A{agreement.version} · AC{ac} · {status[state]}
                        </strong>
                        <div>
                            <Link
                                to="/documents/$id"
                                params={{ id: link.documentId }}
                                search={{
                                    blockId: link.blockId,
                                    revision: link.revision,
                                }}
                            >
                                {link.title} · 修订 {link.revision}
                            </Link>{" "}
                            · 决策人 {person(link.deciderId)}
                        </div>
                        <div className="clause-original">{link.body}</div>
                        {link.revision !== link.newRevision && (
                            <div>
                                <Link
                                    to="/documents/$id"
                                    params={{ id: link.documentId }}
                                    search={{
                                        blockId:
                                            link.after === null
                                                ? undefined
                                                : link.blockId,
                                        revision: link.newRevision,
                                    }}
                                >
                                    当前修订 {link.newRevision}
                                </Link>
                                <div className="clause-original">
                                    {link.after ?? "原文块已移除"}
                                </div>
                            </div>
                        )}
                        {state === "revise" && link.body === link.after && (
                            <p>
                                显示文字相同，但结构、链接、代码或材料已有变化，请对照两版原文。
                            </p>
                        )}
                        {state === "review" &&
                            !link.assessments.some(
                                (a) =>
                                    a.newRevision === link.newRevision &&
                                    a.approved === null,
                            ) && (
                                <p>
                                    由当前修订作者申请，原决策人独立复核。无法独立复核时请重新拟定约定。
                                </p>
                            )}
                        {affected && (
                            <p>
                                旧签署保留，不证明新版。
                                {state !== "review" &&
                                    "请按当前原文重新拟定条件并验证。"}
                            </p>
                        )}
                        {link.candidateIds.length > 0 && (
                            <details>
                                <summary>
                                    {affected ? "受影响" : "关联"}候选{" "}
                                    {link.candidateIds.length} · 证据{" "}
                                    {evidence.length} · 轮次{" "}
                                    {link.roundIds.length}
                                </summary>
                                {item.candidates
                                    .filter((c) =>
                                        link.candidateIds.includes(c.id),
                                    )
                                    .map((c) => (
                                        <div key={c.id}>
                                            <strong>
                                                V{c.version}
                                                {item.acceptedId === c.id
                                                    ? " · 最近认可版"
                                                    : ""}
                                                {item.deliveredId === c.id
                                                    ? " · 已交付"
                                                    : ""}
                                            </strong>
                                            {evidence
                                                .filter(
                                                    (e) =>
                                                        e.candidateId === c.id,
                                                )
                                                .map((e) => (
                                                    <p key={e.id}>{e.body}</p>
                                                ))}
                                            {item.rounds.map((r, index) =>
                                                r.candidateId === c.id &&
                                                link.roundIds.includes(
                                                    r.roundId,
                                                ) ? (
                                                    <p key={r.roundId}>
                                                        第 {index + 1} 轮 · 签署{" "}
                                                        {r.signatures.length} 人
                                                    </p>
                                                ) : null,
                                            )}
                                        </div>
                                    ))}
                            </details>
                        )}
                        {(
                            [
                                ["共用条款待处理", link.shared],
                                ["依赖方需复核", link.downstream],
                            ] as const
                        ).map(([label, list]) =>
                            list.length ? (
                                <div key={label}>
                                    {label}：
                                    {list.map((i) => (
                                        <p key={i.id}>
                                            <Link
                                                to="/items/$id"
                                                params={{ id: i.id }}
                                            >
                                                {i.title}
                                            </Link>
                                            {i.acceptedId
                                                ? " · 已有认可版"
                                                : ""}
                                        </p>
                                    ))}
                                </div>
                            ) : null,
                        )}
                        {link.assessments.map((a) => (
                            <div key={a.id}>
                                <p>
                                    {person(a.applicantId)} 于{" "}
                                    {when(a.createdAt)} 申请复核修订{" "}
                                    {a.newRevision}：{a.reason}
                                </p>
                                {a.newRevision !== link.newRevision && (
                                    <p>
                                        当时差异：{a.before} → {a.after}
                                    </p>
                                )}
                                {a.decidedAt ? (
                                    <p>
                                        {person(link.deciderId)} 于{" "}
                                        {when(a.decidedAt)}{" "}
                                        {a.approved
                                            ? "确认无实质影响"
                                            : "退回复核"}
                                        ：{a.decisionReason}
                                    </p>
                                ) : (
                                    <p>
                                        {a.newRevision === link.newRevision
                                            ? "等待原决策人确认"
                                            : "修订已变化，原申请已失效"}
                                    </p>
                                )}
                            </div>
                        ))}
                        {(link.canApply || link.requestId) && (
                            <Form
                                submit={
                                    link.requestId
                                        ? "提交复核决定"
                                        : "申请无实质影响复核"
                                }
                                onSubmit={(form) => review(link, form)}
                            >
                                {link.requestId && (
                                    <label>
                                        复核结论
                                        <select
                                            name="verdict"
                                            required
                                            defaultValue=""
                                        >
                                            <option value="">请选择</option>
                                            <option value="approve">
                                                确认无实质影响
                                            </option>
                                            <option value="reject">退回</option>
                                        </select>
                                    </label>
                                )}
                                <label>
                                    {link.requestId
                                        ? "确认或退回理由"
                                        : "申请理由"}
                                    <textarea
                                        required
                                        name="reason"
                                        maxLength={100000}
                                    />
                                </label>
                            </Form>
                        )}
                    </section>
                );
            })}
        </div>
    );
}

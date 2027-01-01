import { useRef, useState } from "react";
import { useLogin } from "../identity/session.tsx";
import { useKnowledgeDenial } from "../knowledge/disclosure.tsx";
import { canCommand } from "../../../shared/transitions.ts";
import { when } from "../resource.tsx";
import { Form } from "../ui.tsx";
import { ClausePicker } from "../clauses/panel.tsx";
import {
    AgreementTemplate,
    TemplateChooser,
    type Selection,
} from "../knowledge/templates.tsx";
import {
    DeliveryTerms,
    RuleEditor,
    endpointLabel,
    readRule,
    ruleLabel,
} from "./verification.tsx";
import { MemberSelect } from "../member-select.tsx";
import { basisMatches, sourceCurrent, type StandardProps } from "./standard.ts";

type Agreement = StandardProps["item"]["agreements"][number];
const labels = {
    scope: "包含范围",
    exclusions: "不包含",
    preserve: "保持不变",
};
const fields = ["scope", "exclusions", "preserve"] as const;
const statuses = {
    draft: "草案",
    pending: "待确认",
    active: "已固定",
    superseded: "已替代",
};

export function agreementSummary(
    agreement: Agreement,
    person: StandardProps["person"],
) {
    const { snapshot, version, status, conditions, acceptorId } = agreement;
    return [
        `约定 A${version} · ${statuses[status]} · 执行人 ${person(snapshot.assigneeId)} · 验收人 ${person(acceptorId)}`,
        snapshot.verifierId && `独立验证人：${person(snapshot.verifierId)}`,
        `交付终点：${endpointLabel(snapshot)}`,
        snapshot.independent && "独立审核",
        snapshot.signerIds?.length
            ? "会签人：" + snapshot.signerIds.map(person).join("、")
            : "",
        snapshot.sourceRevision && `依据原文修订 ${snapshot.sourceRevision}`,
        ...fields.map(
            (field) =>
                snapshot[field] && `${labels[field]}：${snapshot[field]}`,
        ),
        ...conditions.map(
            (c, i) =>
                `AC${i + 1} · 修订 ${c.revision} · ${c.required ? "必需" : "可选"}：${c.body} · ${ruleLabel(c, person)}`,
        ),
    ];
}
function changes(before: Agreement, after: Agreement) {
    const left = before.snapshot;
    const right = after.snapshot;
    const changed: string[] = [];
    if (left.assigneeId !== right.assigneeId) changed.push("执行人");
    if (before.acceptorId !== after.acceptorId) changed.push("验收人");
    if (left.verifierId !== right.verifierId) changed.push("独立验证人");
    if (
        left.endpoint !== right.endpoint ||
        left.publishTarget !== right.publishTarget
    )
        changed.push("交付终点");
    if (!!left.independent !== !!right.independent) changed.push("独立审核");
    if (
        (left.signerIds?.length ?? 0) !== (right.signerIds?.length ?? 0) ||
        left.signerIds?.some((id) => !right.signerIds?.includes(id))
    )
        changed.push("会签人");
    if (left.sourceRevision !== right.sourceRevision) changed.push("原文修订");
    if (
        left.decisionIds.length !== right.decisionIds.length ||
        left.decisionIds.some((id, i) => id !== right.decisionIds[i])
    )
        changed.push("正式决定");
    for (const field of fields)
        if (left[field] !== right[field]) changed.push(labels[field]);
    if (
        before.conditions.length !== after.conditions.length ||
        before.conditions.some((c, i) => {
            const next = after.conditions[i];
            return (
                next.id !== c.id ||
                next.revision !== c.revision ||
                next.body !== c.body ||
                next.required !== c.required
            );
        })
    )
        changed.push("验收条件");
    return changed.length ? `变更：${changed.join("、")}` : "内容相同";
}

function Snapshot({
    agreement,
    before,
    person,
    item,
}: Pick<StandardProps, "item" | "person"> & {
    agreement: Agreement;
    before?: Agreement;
}) {
    const { snapshot: s } = agreement;
    const decisionIds = new Set(s.decisionIds);
    const oldSource =
        !sourceCurrent(item) ||
        s.sourceRevision !== (item.source?.revision ?? null);
    return (
        <div className="stack">
            <div>
                <h3>
                    A{agreement.version} · {statuses[agreement.status]}
                </h3>
                <p>
                    执行人：{person(s.assigneeId)}　验收人：
                    {person(agreement.acceptorId)}
                </p>
                {s.verifierId && <p>独立验证人：{person(s.verifierId)}</p>}
                <p className="prose-text">交付终点：{endpointLabel(s)}</p>
                <AgreementTemplate
                    itemId={item.id}
                    agreementId={agreement.id}
                />
                {!!s.signerIds?.length && (
                    <p>
                        会签人：{s.signerIds.map(person).join("、")}
                        （含验收人在内全部通过才认可）
                    </p>
                )}
                {s.independent && (
                    <p className="meta">独立审核 · 提交人不能自批</p>
                )}
                {before && (
                    <p className="meta">
                        与 A{before.version} 相比，{changes(before, agreement)}
                    </p>
                )}
                {oldSource ? (
                    <p className="notice">
                        原文已变化或不可用，此版依据需复核。
                    </p>
                ) : (
                    !basisMatches(item, s) && (
                        <p className="notice">
                            决定已变化或仍有问题待决定，此版不能用于交付。
                        </p>
                    )
                )}
            </div>
            <dl>
                {fields.map((field) => (
                    <div key={field}>
                        <dt className="meta">{labels[field]}</dt>
                        <dd className="prose-text">{s[field] || "未填写"}</dd>
                    </div>
                ))}
            </dl>
            <div>
                {agreement.conditions.map((c, i) => (
                    <p key={c.id} className="prose-text">
                        <strong>AC{i + 1}</strong>{" "}
                        <span className="meta">
                            {c.required ? "必需" : "可选"} · 修订 {c.revision}
                            {!!c.clauseIds?.length &&
                                " · 关联条款 " + c.clauseIds.length + " 条"}
                        </span>
                        　{c.body}
                        <span className="meta rule-label">
                            {ruleLabel(c, person)}
                        </span>
                    </p>
                ))}
            </div>
            <details className="extra">
                <summary>
                    {s.sourceRevision === null
                        ? "无来源"
                        : `原文修订 ${s.sourceRevision}`}{" "}
                    · {s.decisionIds.length} 项决定 · 查看依据
                </summary>
                <p className="meta">
                    {person(agreement.authorId)} 起草于{" "}
                    {when(agreement.createdAt)}
                </p>
                <p className="prose-text">目标：{s.goal}</p>
                {s.description && <p className="prose-text">{s.description}</p>}
                {item.questions.map((q, i) => {
                    const index = q.decisions.findIndex((d) =>
                        decisionIds.has(d.id),
                    );
                    if (index < 0) return null;
                    return (
                        <p key={q.id} className="prose-text">
                            问题 {i + 1} · 决定 {index + 1}：
                            {q.decisions[index].body}
                        </p>
                    );
                })}
            </details>
        </div>
    );
}

function Draft({
    item,
    send,
    members,
    base,
    active,
    selection,
}: Pick<StandardProps, "item" | "send" | "members"> & {
    selection?: Selection;
    base?: Agreement;
    active?: Agreement;
}) {
    type Row = {
        key: number;
        clauseIds?: string[];
        condition?: Agreement["conditions"][number];
        check?: string;
    };
    const [rows, setRows] = useState<Row[]>(() =>
        selection
            ? selection.rules.checks.map((check, key) => ({ check, key }))
            : base
              ? base.conditions.map((condition, key) => ({ key, condition }))
              : [{ key: 0 }],
    );
    const [signers, setSigners] = useState(() =>
        (base?.snapshot.signerIds ?? []).map((id, key) => ({ id, key })),
    );
    const nextSigner = useRef(signers.length);
    const next = useRef(rows.length);
    const assignee =
        item.assigneeId ??
        base?.snapshot.assigneeId ??
        item.questions[0]?.respondentId ??
        item.ownerId;
    const acceptor = base?.acceptorId ?? item.ownerId;
    return (
        <Form
            className="stack action-form"
            replacesForms
            submit="保存草案"
            onSubmit={(data) =>
                send({
                    type: "propose",
                    template: selection
                        ? {
                              templateId: selection.templateId,
                              version: selection.version,
                          }
                        : undefined,
                    sourceRevision: item.source?.revision ?? null,
                    assigneeId: String(data.get("执行人")),
                    acceptorId: String(data.get("验收人")),
                    verifierId: data.get("verifierId")?.toString(),
                    endpoint: data.get("endpoint") as "candidate" | "publish",
                    publishTarget: data.get("publishTarget")?.toString(),
                    independent: data.has("independent"),
                    signerIds: data.getAll("会签人").map(String),
                    scope: String(data.get("scope")),
                    exclusions: String(data.get("exclusions")),
                    preserve: String(data.get("preserve")),
                    conditions: rows.map(
                        ({ key, condition, clauseIds, check }) => ({
                            ...(!check ? readRule(data, key) : {}),
                            clauseIds: clauseIds ?? condition?.clauseIds ?? [],
                            ...(condition &&
                            active?.conditions.some(
                                (c) => c.id === condition.id,
                            )
                                ? { id: condition.id }
                                : {}),
                            body: String(data.get(`body-${key}`)),
                            required: !!check || data.has(`required-${key}`),
                        }),
                    ),
                })
            }
        >
            {item.roundId && <p className="notice">保存草案将终止本轮验收。</p>}
            <div className="roles">
                {(["执行人", "验收人"] as const).map((role) => {
                    const id = role === "执行人" ? assignee : acceptor;
                    return (
                        <label key={role}>
                            {role}
                            <MemberSelect
                                name={role}
                                members={members}
                                initialId={id}
                                placeholder="请选择成员"
                            />
                        </label>
                    );
                })}
            </div>
            <details
                className="extra"
                open={
                    !!base?.snapshot.independent ||
                    !!base?.snapshot.signerIds?.length
                }
            >
                <summary>独立审核与会签</summary>
                <div className="stack">
                    <label className="check">
                        <input
                            type="checkbox"
                            name="independent"
                            defaultChecked={base?.snapshot.independent}
                        />
                        独立审核（执行人不得自批）
                    </label>
                    <p className="meta">
                        验收人已计入签署名单。所有人通过才认可，任一人退回即结束本轮。成员失去权限后，需由负责人重拟约定。
                    </p>
                    {signers.map(({ id, key }, i) => (
                        <div key={key} className="row wrap">
                            <label>
                                会签人 {i + 1}
                                <MemberSelect
                                    name="会签人"
                                    members={members}
                                    initialId={id}
                                    placeholder="请选择成员"
                                />
                            </label>
                            <button
                                type="button"
                                aria-label={"移除会签人 " + (i + 1)}
                                onClick={() =>
                                    setSigners(
                                        signers.filter((s) => s.key !== key),
                                    )
                                }
                            >
                                移除
                            </button>
                        </div>
                    ))}
                    <button
                        type="button"
                        disabled={signers.length >= 49}
                        onClick={() =>
                            setSigners([
                                ...signers,
                                { id: "", key: nextSigner.current++ },
                            ])
                        }
                    >
                        添加会签人
                    </button>
                </div>
            </details>
            <DeliveryTerms base={base} members={members} />
            {fields.map((field) => (
                <label key={field}>
                    {labels[field]}
                    <textarea
                        name={field}
                        readOnly={!!selection}
                        maxLength={10000}
                        rows={2}
                        defaultValue={
                            selection?.rules[field] ?? base?.snapshot[field]
                        }
                    />
                </label>
            ))}
            <p className="meta">
                每条条件写明检查方法和所需证据，至少保留一条必需条件。
            </p>
            {rows.map(({ key, condition, clauseIds, check }, i) => (
                <div key={key}>
                    <div className="row wrap between">
                        <label htmlFor={`condition-${key}`}>AC{i + 1}</label>
                        {!check && rows.length > 1 && (
                            <button
                                type="button"
                                className="quiet meta"
                                aria-label={`移除 AC${i + 1}`}
                                onClick={() =>
                                    setRows(rows.filter((r) => r.key !== key))
                                }
                            >
                                移除
                            </button>
                        )}
                    </div>
                    <textarea
                        id={`condition-${key}`}
                        aria-label={`AC${i + 1}`}
                        name={`body-${key}`}
                        required
                        rows={2}
                        maxLength={100000}
                        defaultValue={check ?? condition?.body}
                        readOnly={!!check}
                    />
                    {check ? (
                        <p className="meta">模板检查 · 必需 · 不可豁免</p>
                    ) : (
                        <RuleEditor
                            row={key}
                            index={i + 1}
                            condition={condition}
                            members={members}
                        />
                    )}
                    <ClausePicker
                        item={item}
                        value={clauseIds ?? condition?.clauseIds ?? []}
                        onChange={(ids) =>
                            setRows(
                                rows.map((row) =>
                                    row.key === key
                                        ? { ...row, clauseIds: ids }
                                        : row,
                                ),
                            )
                        }
                    />
                </div>
            ))}
            <button
                type="button"
                data-conditions-changed={
                    !!selection ||
                    (!!base && base.status === "superseded") ||
                    rows.length !== (base?.conditions.length ?? 1) ||
                    rows.some((row, i) => row.key !== i || !!row.clauseIds) ||
                    signers.length !==
                        (base?.snapshot.signerIds?.length ?? 0) ||
                    signers.some((s, i) => s.key !== i)
                }
                disabled={rows.length >= 100}
                onClick={() => setRows([...rows, { key: next.current++ }])}
            >
                添加条件
            </button>
        </Form>
    );
}

export function AgreementEditor({
    item,
    userId,
    send,
    person,
    members,
}: StandardProps) {
    const [editing, setEditing] = useState(false);
    const active = item.agreements.find((a) => a.id === item.agreementId);
    const proposal = item.agreements.find(
        (a) => a.status === "draft" || a.status === "pending",
    );
    const [reuse, setReuse] = useState<string>();
    const [selection, setSelection] = useState<Selection>();
    const { session } = useLogin();
    const deny = useKnowledgeDenial();
    if (
        selection?.projectId &&
        !session.workspaces
            .find((w) => w.id === item.workspaceId)
            ?.projects.some((project) => project.id === selection.projectId)
    ) {
        setSelection(undefined);
        setEditing(false);
    }
    const base = proposal ?? active;
    const draftBase =
        item.agreements.find((a) => a.id === reuse) ??
        base ??
        item.agreements.at(-1);
    const owner = userId === item.ownerId;
    const open = canCommand(item.status, "propose");
    const blocked = !sourceCurrent(item)
        ? "请先复核原文，再起草约定。"
        : item.questions.some((q) => {
                const d = q.decisions.at(-1);
                return d
                    ? d.sourceRevision !== (item.source?.revision ?? null)
                    : q.blocking;
            })
          ? "请负责人先对阻塞问题作出决定，并重新确认基于旧原文的决定。"
          : null;
    const current = base && !base.revoked && basisMatches(item, base.snapshot);
    const previous = item.agreements.filter(
        (a) => a !== active && a !== proposal,
    );
    return (
        <div className="agreement-editor stack">
            {proposal && (
                <Snapshot
                    agreement={proposal}
                    before={active ?? previous.at(-1)}
                    item={item}
                    person={person}
                />
            )}
            {active && (
                <Snapshot
                    agreement={active}
                    before={item.agreements.find(
                        (a) => a.version === active.version - 1,
                    )}
                    item={item}
                    person={person}
                />
            )}
            {previous.length > 0 && (
                <details className="extra">
                    <summary>查看以往约定 · {previous.length}</summary>
                    {previous.map((a, i) => (
                        <Snapshot
                            key={a.id}
                            agreement={a}
                            before={previous[i - 1]}
                            item={item}
                            person={person}
                        />
                    ))}
                </details>
            )}
            {open && proposal?.revoked && (
                <p className="notice">
                    候选约定的成员权限已变化，请负责人重拟约定。
                </p>
            )}
            {open && blocked && <p className="meta">{blocked}</p>}
            {open &&
                !blocked &&
                !owner &&
                (!active || proposal || !current) && (
                    <p className="meta">
                        等待负责人{proposal && current ? "固定" : "起草"}约定。
                    </p>
                )}
            {!editing &&
                current &&
                proposal &&
                owner &&
                canCommand(item.status, "requestConfirmation") && (
                    <Form
                        key={proposal.id + proposal.status}
                        className="stack action-form"
                        submit={`${proposal.status === "draft" ? "提交确认" : "固定约定"} A${proposal.version}`}
                        onSubmit={() =>
                            send({
                                type:
                                    proposal.status === "draft"
                                        ? "requestConfirmation"
                                        : "activate",
                                agreementId: proposal.id,
                            })
                        }
                    />
                )}
            {!proposal &&
                active &&
                current &&
                item.assigneeId !== active.snapshot.assigneeId &&
                canCommand(item.status, "assign") &&
                (owner && !editing ? (
                    <Form
                        className="stack action-form"
                        submit={`指派给 ${person(active.snapshot.assigneeId)}`}
                        onSubmit={() =>
                            send({
                                type: "assign",
                                assigneeId: active.snapshot.assigneeId,
                            })
                        }
                    />
                ) : (
                    !owner && <p className="meta">等待负责人指派执行人。</p>
                ))}
            {open && !blocked && owner && (
                <>
                    {!editing && (
                        <TemplateChooser
                            itemId={item.id}
                            choose={(entry) => {
                                setSelection(entry);
                                setEditing(true);
                            }}
                        />
                    )}
                    {!editing && previous.length > 0 && (
                        <details className="extra">
                            <summary>沿用旧约定文稿</summary>
                            <div className="row wrap">
                                {previous.map((a) => (
                                    <button
                                        key={a.id}
                                        type="button"
                                        onClick={() => {
                                            setReuse(a.id);
                                            setEditing(true);
                                        }}
                                    >
                                        沿用 A{a.version}
                                    </button>
                                ))}
                            </div>
                        </details>
                    )}
                    <button
                        type="button"
                        aria-expanded={editing}
                        onClick={() => {
                            setReuse(undefined);
                            setSelection(undefined);
                            setEditing(!editing);
                        }}
                    >
                        {editing
                            ? "放弃本次编辑"
                            : base
                              ? "重拟约定"
                              : "起草约定"}
                    </button>
                    {editing && selection && (
                        <p role="status" className="meta">
                            已带入模板 V{selection.version}
                            。保留原有范围和必需检查，可添加补充条件。请核对角色后保存草案。
                        </p>
                    )}
                    {editing && !selection && draftBase && (
                        <p className="meta">
                            沿用 A{draftBase.version}{" "}
                            的文稿。请核对当前执行人、签署人和条款，保存后生成新版。
                        </p>
                    )}
                    {editing && (
                        <Draft
                            base={selection ? undefined : draftBase}
                            selection={selection}
                            active={active}
                            item={item}
                            members={members}
                            send={async (intent) => {
                                try {
                                    await send(intent);
                                } catch (error) {
                                    if (selection) await deny(error);
                                    throw error;
                                }
                                setSelection(undefined);
                                setReuse(undefined);
                                setEditing(false);
                            }}
                        />
                    )}
                </>
            )}
        </div>
    );
}

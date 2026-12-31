import { useRef, useState } from "react";
import { canCommand } from "../../../shared/transitions.ts";
import { when } from "../resource.tsx";
import { Form } from "../ui.tsx";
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
        snapshot.sourceRevision && `依据原文修订 ${snapshot.sourceRevision}`,
        ...fields.map(
            (field) =>
                snapshot[field] && `${labels[field]}：${snapshot[field]}`,
        ),
        ...conditions.map(
            (c, i) =>
                `AC${i + 1} · 修订 ${c.revision} · ${c.required ? "必需" : "可选"}：${c.body}`,
        ),
    ];
}
function changes(before: Agreement, after: Agreement) {
    const left = before.snapshot;
    const right = after.snapshot;
    const changed: string[] = [];
    if (left.assigneeId !== right.assigneeId) changed.push("执行人");
    if (before.acceptorId !== after.acceptorId) changed.push("验收人");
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
                        </span>
                        　{c.body}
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
                <p>交付终点：候选稿</p>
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
}: Pick<StandardProps, "item" | "send" | "members"> & {
    base?: Agreement;
    active?: Agreement;
}) {
    type Row = { key: number; condition?: Agreement["conditions"][number] };
    const [rows, setRows] = useState<Row[]>(() =>
        base
            ? base.conditions.map((condition, key) => ({ key, condition }))
            : [{ key: 0 }],
    );
    const next = useRef(rows.length);
    const assignee =
        base?.snapshot.assigneeId ??
        item.questions[0]?.respondentId ??
        item.assigneeId ??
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
                    sourceRevision: item.source?.revision ?? null,
                    assigneeId: String(data.get("执行人")),
                    acceptorId: String(data.get("验收人")),
                    scope: String(data.get("scope")),
                    exclusions: String(data.get("exclusions")),
                    preserve: String(data.get("preserve")),
                    conditions: rows.map(({ key, condition }) => ({
                        ...(condition &&
                        active?.conditions.some((c) => c.id === condition.id)
                            ? { id: condition.id }
                            : {}),
                        body: String(data.get(`body-${key}`)),
                        required: data.has(`required-${key}`),
                    })),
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
            {fields.map((field) => (
                <label key={field}>
                    {labels[field]}
                    <textarea
                        name={field}
                        maxLength={10000}
                        rows={2}
                        defaultValue={base?.snapshot[field]}
                    />
                </label>
            ))}
            <p className="meta">
                每条条件写明检查方法和所需证据，至少保留一条必需条件。
            </p>
            {rows.map(({ key, condition }, i) => (
                <div key={key}>
                    <div className="row wrap between">
                        <label htmlFor={`condition-${key}`}>AC{i + 1}</label>
                        <label className="check">
                            <input
                                type="checkbox"
                                name={`required-${key}`}
                                defaultChecked={condition?.required ?? true}
                            />
                            必需
                        </label>
                        {rows.length > 1 && (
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
                        defaultValue={condition?.body}
                    />
                </div>
            ))}
            <button
                type="button"
                data-conditions-changed={
                    rows.length !== (base?.conditions.length ?? 1) ||
                    rows.some((row, i) => row.key !== i)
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
    const base = proposal ?? active;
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
    const current = base && basisMatches(item, base.snapshot);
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
                    <button
                        type="button"
                        aria-expanded={editing}
                        onClick={() => setEditing(!editing)}
                    >
                        {editing
                            ? "放弃本次编辑"
                            : base
                              ? "重拟约定"
                              : "起草约定"}
                    </button>
                    {editing && (
                        <Draft
                            base={base}
                            active={active}
                            item={item}
                            members={members}
                            send={async (intent) => {
                                await send(intent);
                                setEditing(false);
                            }}
                        />
                    )}
                </>
            )}
        </div>
    );
}

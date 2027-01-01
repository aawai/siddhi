import { useEffect, useId, useMemo, useState } from "react";
import { activeRevisionScope } from "../../../shared/items.ts";
import { DecisionFields, readEvidence } from "./decision-fields.tsx";
import type { StandardProps } from "../items/standard.ts";
import { MaterialEditor, type Manifest } from "./materials.tsx";
import { useExceptionWindow } from "./approvals.tsx";
import { Dialog, Form } from "../ui.tsx";
import { ApiError } from "../api.ts";
import type { ConditionReport } from "../../../shared/suggestions.ts";

type Item = StandardProps["item"];
type Send = StandardProps["send"];
type Agreement = Item["agreements"][number];

type Range = NonNullable<Item["revisionScopes"][number]["range"]>;
function linesOf(body: string) {
    return body.split(/\r\n?|\n/);
}
function lineLabel(range: Range) {
    return range.first === range.last
        ? `第 ${range.first} 行`
        : `第 ${range.first} 至 ${range.last} 行`;
}
export function readRange(data: FormData) {
    return data.has("first")
        ? { first: Number(data.get("first")), last: Number(data.get("last")) }
        : undefined;
}
export function RevisionFields({
    body,
    initial,
    correction = false,
    expanding = false,
}: {
    body: string;
    initial?: Range;
    correction?: boolean;
    expanding?: boolean;
}) {
    const [partial, setPartial] = useState(!!initial);
    const count = useMemo(() => linesOf(body).length, [body]);
    return (
        <>
            {(!initial || expanding) && (
                <label className="check">
                    <input
                        type="checkbox"
                        checked={expanding ? !partial : partial}
                        onChange={() => setPartial(!partial)}
                    />
                    {expanding
                        ? "解除范围限制，允许修改全文和材料"
                        : "仅允许局部修订"}
                </label>
            )}
            {partial && (
                <>
                    <p className="meta">
                        共 {count}{" "}
                        行。只可改动指定行的内容，不可增删行或更换材料。
                    </p>
                    <div className="row wrap">
                        <label>
                            起始行
                            <input
                                required
                                type="number"
                                name="first"
                                min={expanding ? 1 : (initial?.first ?? 1)}
                                max={
                                    expanding
                                        ? initial?.first
                                        : (initial?.last ?? count)
                                }
                                defaultValue={initial?.first}
                            />
                        </label>
                        <label>
                            结束行
                            <input
                                required
                                type="number"
                                name="last"
                                min={
                                    expanding
                                        ? initial?.last
                                        : (initial?.first ?? 1)
                                }
                                max={
                                    expanding ? count : (initial?.last ?? count)
                                }
                                defaultValue={initial?.last}
                            />
                        </label>
                    </div>
                    {correction && (
                        <label>
                            纠错理由
                            <textarea
                                name="reason"
                                required
                                maxLength={100000}
                            />
                        </label>
                    )}
                </>
            )}
        </>
    );
}
export function RevisionScope({
    item,
    agreement,
    person,
    userId,
    send,
}: StandardProps & { agreement: Agreement }) {
    const scope = activeRevisionScope(item);
    if (!scope) return null;
    const canExpand =
        item.status === "working" &&
        [item.ownerId, agreement.acceptorId, scope.authorId].includes(userId) &&
        !(agreement.snapshot.independent && userId === item.assigneeId);
    return (
        <div className="stack" key={scope.id}>
            <p>
                <strong>
                    仅限修订 V{scope.source.version} 正文
                    {lineLabel(scope.range)}
                </strong>{" "}
                · {person(scope.authorId)} 授权
            </p>
            <p>{scope.reason}</p>
            {canExpand && (
                <details>
                    <summary>扩大修订范围</summary>
                    <Form
                        replacesForms
                        submit="确认扩大授权"
                        onSubmit={(data) =>
                            send({
                                type: "expandRevision",
                                revisionScopeId: scope.id,
                                range: readRange(data) ?? null,
                                reason: String(data.get("reason")),
                            })
                        }
                    >
                        <RevisionFields
                            body={scope.source.body}
                            initial={scope.range}
                            expanding
                        />
                        <label>
                            扩大理由
                            <textarea
                                name="reason"
                                required
                                maxLength={100000}
                            />
                        </label>
                    </Form>
                </details>
            )}
        </div>
    );
}

function CandidateBody({
    base,
    range,
}: {
    base?: Item["candidates"][number];
    range?: Range;
}) {
    const bodyId = useId();
    const replacementId = useId();
    const lines = useMemo(() => base && linesOf(base.body), [base]);
    const [line, setLine] = useState(range ? range.first - 1 : -1);
    const [replacement, setReplacement] = useState(() =>
        range ? lines!.slice(line, range.last).join("\n") : "",
    );
    const [body, setBody] = useState(base?.body ?? "");
    const limited = lines && line >= 0;
    const result = limited
        ? lines
              .toSpliced(line, range ? range.last - line : 1, replacement)
              .join("\n")
        : body;
    return (
        <>
            {!range && lines && lines.length > 1 && (
                <label>
                    仅修改正文第几行（共 {lines.length} 行）
                    <input
                        type="number"
                        min={1}
                        max={lines.length}
                        disabled={
                            limited
                                ? replacement !== lines[line]
                                : body !== base?.body
                        }
                        onChange={(event) => {
                            const next =
                                event.target.validity.valid &&
                                event.target.value
                                    ? event.target.valueAsNumber - 1
                                    : -1;
                            setLine(next);
                            setReplacement(lines[next] ?? "");
                        }}
                    />
                    <span className="meta">
                        留空可编辑整篇。编辑前指定行号，其他正文保持原样，提交前可核对全文。
                    </span>
                </label>
            )}
            {limited && (
                <>
                    <label htmlFor={replacementId}>
                        修改
                        {lineLabel(
                            range ?? { first: line + 1, last: line + 1 },
                        )}
                    </label>
                    <textarea
                        id={replacementId}
                        value={replacement}
                        onChange={(event) => setReplacement(event.target.value)}
                        rows={2}
                        maxLength={100000}
                    />
                </>
            )}
            <label htmlFor={bodyId}>候选正文</label>
            <textarea
                id={bodyId}
                name="body"
                value={result}
                readOnly={!!limited}
                onChange={(event) => setBody(event.target.value)}
                rows={5}
                required
                maxLength={100000}
                data-conditions-changed={
                    result !== (limited ? lines.join("\n") : (base?.body ?? ""))
                }
            />
        </>
    );
}

export function SubmitCandidate({
    item,
    agreement,
    version,
    send,
    decisions,
}: {
    item: Item;
    agreement: Agreement;
    version: number;
    send: Send;
    decisions: Map<string, string>;
}) {
    const { decisionIds } = agreement.snapshot;
    const scope = activeRevisionScope(item);
    const [selected, setBase] = useState<Item["candidates"][number]>();
    const latest = item.candidates.at(-1);
    const base = scope
        ? latest?.status === "submitted" || latest?.status === "review"
            ? latest
            : scope.source
        : selected;
    const [generation, setGeneration] = useState(0);
    const [materials, setMaterials] = useState<Manifest>({
        attachmentIds: [],
        sources: [],
    });
    return (
        <Form
            replacesForms
            submit={`提交候选 V${version}`}
            onSubmit={(data) =>
                send({
                    type: "submit",
                    ...(scope
                        ? { revisionScopeId: scope.id }
                        : {
                              attachmentIds: materials.attachmentIds,
                              sources: materials.sources,
                              gitRevisionId: materials.git?.id,
                          }),
                    agreementId: agreement.id,
                    body: String(data.get("body")),
                    implementations: readEvidence(data, decisionIds),
                })
            }
        >
            {!scope && !!item.candidates.length && (
                <details>
                    <summary>沿用旧候选文稿</summary>
                    <p className="meta">
                        复制正文、材料和仍适用的决定回执，不沿用验收证据或签署。旧版本不变。
                    </p>
                    <div className="row wrap">
                        {item.candidates.map((candidate) => (
                            <button
                                key={candidate.id}
                                type="button"
                                onClick={(e) => {
                                    const form = e.currentTarget.form!;
                                    if (
                                        (materials.git ||
                                            materials.sources.length ||
                                            materials.attachmentIds.length ||
                                            Array.from(
                                                form.querySelectorAll(
                                                    "input,textarea",
                                                ),
                                            ).some(
                                                (el) =>
                                                    (el as HTMLInputElement)
                                                        .value,
                                            )) &&
                                        !window.confirm(
                                            "用旧候选替换正在编辑的文稿和材料？",
                                        )
                                    )
                                        return;
                                    setGeneration(generation + 1);
                                    setBase(candidate);
                                    setMaterials({
                                        attachmentIds:
                                            candidate.attachmentIds ?? [],
                                        sources: candidate.sources ?? [],
                                        git: candidate.git,
                                    });
                                }}
                            >
                                沿用 V{candidate.version}
                            </button>
                        ))}
                    </div>
                </details>
            )}
            <div className="stack" key={scope?.id ?? generation}>
                {base && (
                    <p className="meta">
                        已沿用 V{base.version}，请核对内容和材料后提交。
                    </p>
                )}
                <CandidateBody base={base} range={scope?.range} />
                <DecisionFields
                    ids={decisionIds}
                    decisions={decisions}
                    initial={base?.implementations}
                />
                {!scope && base && (
                    <button
                        type="button"
                        data-conditions-changed="true"
                        onClick={() => {
                            if (
                                !window.confirm(
                                    "清空当前编辑的候选文稿和材料？",
                                )
                            )
                                return;
                            setGeneration(generation + 1);
                            setBase(undefined);
                            setMaterials({ attachmentIds: [], sources: [] });
                        }}
                    >
                        改用空白文稿
                    </button>
                )}
                {!scope && (
                    <MaterialEditor
                        item={item}
                        value={materials}
                        change={setMaterials}
                    />
                )}
            </div>
        </Form>
    );
}

export function Verify({
    send,
    candidateId,
    condition,
    label,
    report,
    current,
    reload,
}: {
    send: Send;
    candidateId: string;
    condition: Agreement["conditions"][number];
    label: string;
    report: ConditionReport;
    current: boolean;
    reload: () => void;
}) {
    const check =
        report.candidateId === candidateId
            ? report.checks.find((row) => row.conditionId === condition.id)
            : undefined;
    // Bind once, only after this item revision has a matching report. A
    // pending round and its reopened candidate share an ID, not eligibility.
    const [binding, setBinding] = useState<{
        seen: string | null | undefined;
    }>();
    useEffect(() => {
        if (!binding && current && check)
            setBinding({
                seen:
                    check.state === "changed"
                        ? undefined
                        : check.dependencyDigest,
            });
    }, [binding, current, check]);
    if (!binding) return null;
    const { seen } = binding;
    const blocked =
        !current ||
        !check ||
        check.state === "draft" ||
        check.state === "basis" ||
        check.state === "clause" ||
        check.state === "blocked";
    const changed = seen !== check?.dependencyDigest;
    const dependencies = report.dependencies.filter(
        (d) => !check?.excluded.includes(d.id),
    );
    return (
        <>
            {(blocked || changed || dependencies.length > 0) && (
                <div className="stack">
                    {dependencies.length > 0 && (
                        <p className="meta">
                            {label} 核验依据：
                            {dependencies
                                .map(
                                    (d) =>
                                        d.title +
                                        (d.version
                                            ? " · V" + d.version
                                            : "（待就绪）"),
                                )
                                .join("、")}
                        </p>
                    )}
                    {blocked ? (
                        <p className="notice">
                            请先核对当前约定、条款与依赖状态。
                        </p>
                    ) : (
                        changed && (
                            <p className="notice">
                                依赖版本已变化，请核验最新版本后再记录本条证据。
                            </p>
                        )
                    )}
                    <div className="row wrap">
                        <button type="button" onClick={reload}>
                            更新 {label} 依赖
                        </button>
                        {changed && !blocked && (
                            <button
                                type="button"
                                onClick={() =>
                                    setBinding({
                                        seen: check?.dependencyDigest,
                                    })
                                }
                            >
                                已按最新依赖重新核验 {label}
                            </button>
                        )}
                    </div>
                </div>
            )}
            <Form
                className="delivery-verify"
                submitDisabled={blocked || changed}
                submit={`记录 ${label}`}
                onSubmit={async (data) => {
                    if (blocked || changed)
                        throw new ApiError(422, {
                            code: "DEPENDENCY_STALE",
                            message: "请先核对约定和当前依赖再记录证据。",
                            details: {},
                        });
                    try {
                        await send({
                            type: "verify",
                            candidateId,
                            conditionId: condition.id,
                            conditionRevision: condition.revision,
                            ...(seen ? { dependencyDigest: seen } : {}),
                            verdict: data.get("verdict") as "pass" | "fail",
                            body: String(data.get("body")),
                        });
                    } catch (error) {
                        if (error instanceof ApiError && error.status === 422)
                            reload();
                        throw error;
                    }
                }}
            >
                <label>
                    {label} 结果
                    <select name="verdict" required defaultValue="">
                        <option value="" disabled>
                            请选择
                        </option>
                        <option value="pass">通过</option>
                        <option value="fail">未通过</option>
                    </select>
                </label>
                <label>
                    {label} 证据
                    <textarea
                        name="body"
                        rows={1}
                        required
                        maxLength={100000}
                    />
                </label>
            </Form>
        </>
    );
}

export function Sign({
    item,
    round,
    version,
    send,
}: {
    item: Item;
    round: Item["rounds"][number];
    version: number;
    send: Send;
}) {
    const [returning, setReturning] = useState(false);
    const { roundId, candidateId, agreementId, evidence } = round;
    const baseline = { roundId, candidateId, agreementId, evidence };
    const { deadline, expired, invalidated } = useExceptionWindow(item, round);
    const source = item.candidates.find((c) => c.id === candidateId)!;
    return (
        <div className="stack">
            <div className="row wrap">
                {expired || invalidated ? (
                    <p className="notice">
                        {invalidated
                            ? "恢复前的例外已失效，不能签署。请退回重新验证。"
                            : "例外已到期，不能签署。请退回重新核对。"}
                    </p>
                ) : (
                    <Form
                        replacesForms
                        submit={`验收通过 V${version}`}
                        onSubmit={() => send({ type: "accept", baseline })}
                    >
                        {deadline && (
                            <label className="check">
                                <input type="checkbox" required />
                                确认带例外验收
                            </label>
                        )}
                    </Form>
                )}
                <button
                    type="button"
                    aria-expanded={returning}
                    onClick={() => setReturning(!returning)}
                >
                    {returning ? "收起退回理由" : "退回修改"}
                </button>
            </div>
            <div hidden={!returning}>
                <Form
                    replacesForms
                    submit={`确认退回 V${version}`}
                    onSubmit={(data) =>
                        send({
                            type: "return",
                            baseline,
                            reason: String(data.get("reason")),
                            range: readRange(data),
                        })
                    }
                >
                    <label>
                        退回理由
                        <textarea name="reason" required maxLength={100000} />
                    </label>
                    <RevisionFields
                        body={source.body}
                        initial={activeRevisionScope(item)?.range}
                    />
                </Form>
            </div>
        </div>
    );
}

export function Abandon({
    candidate,
    send,
}: {
    candidate: Item["candidates"][number];
    send: Send;
}) {
    const [confirm, setConfirm] = useState(false);
    return (
        <>
            <button
                type="button"
                className="quiet warn"
                onClick={() => setConfirm(true)}
            >
                放弃候选 V{candidate.version}
            </button>
            {confirm && (
                <Dialog
                    title={`放弃候选 V${candidate.version}？`}
                    onClose={() => setConfirm(false)}
                >
                    <Form
                        danger
                        replacesForms
                        submit={`确认放弃 V${candidate.version}`}
                        onSubmit={() =>
                            send({ type: "abandon", candidateId: candidate.id })
                        }
                    >
                        <p>
                            保留本版正文和证据。
                            {candidate.status === "review" &&
                                "本轮验收将失效。"}
                            继续交付需要提交新版本。
                        </p>
                    </Form>
                </Dialog>
            )}
        </>
    );
}

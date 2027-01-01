import { useEffect, useState } from "react";
import type { StandardProps } from "../items/standard.ts";
import { when } from "../resource.tsx";
import { Form } from "../ui.tsx";

type Item = StandardProps["item"];
type Candidate = Item["candidates"][number];
type Agreement = Item["agreements"][number];
type Grant = Item["publications"][number];

// Wake up only at a deadline. Long exception periods exceed a browser timer's range.
export function useExpired(expiresAt?: string) {
    const [, refresh] = useState(0);
    const end = expiresAt ? Date.parse(expiresAt) : Infinity;
    useEffect(() => {
        if (!Number.isFinite(end)) return;
        let timer: number;
        function schedule() {
            const left = end - Date.now();
            if (left > 0)
                timer = window.setTimeout(schedule, Math.min(left, 2147483647));
            else refresh((n) => n + 1);
        }
        schedule();
        return () => window.clearTimeout(timer);
    }, [end]);
    return end <= Date.now();
}

export function useExceptionWindow(item: Item, round?: Item["rounds"][number]) {
    let first: string | undefined;
    let invalidated = false;
    for (const proof of round?.evidence ?? []) {
        if (!proof.exceptionId) continue;
        const record = item.exceptions.find((x) => x.id === proof.exceptionId)!;
        if (!record.currentGeneration) invalidated = true;
        if (!first || Date.parse(record.expiresAt) < Date.parse(first))
            first = record.expiresAt;
    }
    const expired = useExpired(first);
    return { deadline: first, expired, invalidated };
}

function ExceptionRecord({
    record,
    person,
    current,
}: Pick<StandardProps, "person"> & {
    record: Item["exceptions"][number];
    current: boolean;
}) {
    const expired = useExpired(record.expiresAt);
    return (
        <div className="delivery-round">
            <strong>
                限时例外 ·{" "}
                {!record.currentGeneration
                    ? "恢复前的例外已失效，须重新验证"
                    : expired
                      ? "已到期"
                      : current
                        ? "未到期"
                        : "仅作历史"}
            </strong>
            <p className="meta">
                {person(record.authorId)} 于 {when(record.createdAt)} 批准，截止{" "}
                {when(record.expiresAt)}
            </p>
            <p className="prose-text">原因：{record.reason}</p>
            <p className="prose-text">后续处理：{record.followUp}</p>
        </div>
    );
}

export function Exceptions({
    item,
    candidate,
    person,
    condition,
    latest,
    approve,
    submitDisabled,
    label,
}: Pick<StandardProps, "item" | "person"> & {
    candidate: Candidate;
    condition: Agreement["conditions"][number];
    latest?: Item["evidence"][number];
    approve?: StandardProps["send"];
    submitDisabled: boolean;
    label: string;
}) {
    const records = item.exceptions.filter(
        (x) => x.candidateId === candidate.id && x.conditionId === condition.id,
    );
    const last = records.at(-1);
    return (
        <>
            {records.map((record) => (
                <ExceptionRecord
                    key={record.id}
                    record={record}
                    person={person}
                    current={
                        record.evidenceId === latest?.id && record === last
                    }
                />
            ))}
            {approve &&
                latest?.verdict === "fail" &&
                latest.itemRevision !== null &&
                last?.evidenceId !== latest.id && (
                    <details key={latest.id}>
                        <summary>批准 {label} 限时例外</summary>
                        <Form
                            className="stack"
                            submit={`确认例外 V${candidate.version} · ${label}`}
                            submitDisabled={submitDisabled}
                            onSubmit={(data) =>
                                approve({
                                    type: "approveException",
                                    candidateId: candidate.id,
                                    conditionId: condition.id,
                                    conditionRevision: condition.revision,
                                    evidenceId: latest.id,
                                    reason: String(data.get("reason")),
                                    followUp: String(data.get("followUp")),
                                    expiresAt: new Date(
                                        String(data.get("expiresAt")),
                                    ).toISOString(),
                                })
                            }
                        >
                            <p>
                                仅适用于本版的这条失败证据，不改变核对结果。到期后不得据此签署或发布。
                            </p>
                            {submitDisabled && (
                                <p className="notice">
                                    尚未确认本条失败证据有效，暂不能批准。已保留填写内容。
                                </p>
                            )}
                            <label>
                                例外原因
                                <textarea
                                    name="reason"
                                    rows={2}
                                    required
                                    maxLength={100000}
                                />
                            </label>
                            <label>
                                后续处理
                                <textarea
                                    name="followUp"
                                    rows={2}
                                    required
                                    maxLength={100000}
                                />
                            </label>
                            <label>
                                例外截止（本地时间，最长 30 天）
                                <input
                                    name="expiresAt"
                                    type="datetime-local"
                                    step="1"
                                    required
                                />
                            </label>
                        </Form>
                    </details>
                )}
        </>
    );
}

const outcomes = {
    pending: "待核对回执",
    unknown: "结果未知",
    failed: "发布失败",
    success: "发布成功",
    revoked: "授权已撤销",
};

function Publication({
    grant,
    candidate,
    item,
    send,
    userId,
    person,
}: StandardProps & { grant: Grant; candidate: Candidate }) {
    const expired = useExpired(
        grant.status === "pending" ? grant.expiresAt : undefined,
    );
    const round =
        grant.status === "pending" &&
        item.rounds.find((r) => r.roundId === grant.roundId);
    const { expired: proofExpired, invalidated } = useExceptionWindow(
        item,
        round || undefined,
    );
    const [historical, setHistorical] = useState(false);
    const stale = grant.stale || expired || proofExpired || invalidated;
    const required = stale || grant.status === "unknown";
    const reconcile = required || historical;
    const original = grant.receipts[0]?.identifier;
    const open = grant.status === "pending" || grant.status === "unknown";
    return (
        <div className="delivery-round">
            <strong>
                V{candidate.version} ·{" "}
                {grant.status === "pending" && stale
                    ? expired
                        ? "授权已到期"
                        : proofExpired
                          ? "签署依据中的例外已到期"
                          : "授权已失效"
                    : outcomes[grant.status]}
            </strong>
            <p className="meta">
                {person(grant.authorId)} 于 {when(grant.createdAt)} 授权，截止{" "}
                {when(grant.expiresAt)}
            </p>
            <p>目标：{grant.target}</p>
            <p className="meta">候选摘要：{grant.digest}</p>
            {grant.receipts.map((receipt, index) => (
                <div key={index}>
                    <p>
                        {receipt.reconciled && "对账："}
                        {outcomes[receipt.outcome]} · {receipt.identifier}
                    </p>
                    <p className="prose-text">{receipt.evidence}</p>
                    <p className="meta">
                        {person(receipt.authorId)} 核对于{" "}
                        {when(receipt.createdAt)}
                    </p>
                </div>
            ))}
            {grant.recovered && (
                <p className="prose-text">
                    恢复前已核对：{outcomes[grant.recovered.outcome]} ·{" "}
                    {when(grant.recovered.recordedAt)} · 回执{" "}
                    {grant.recovered.receiptId}
                </p>
            )}
            {open && reconcile && (
                <p className="notice">
                    请先核对原操作，不能重复发布。仅可补录已查明的成功或失败结果。
                </p>
            )}
            {grant.status === "revoked" && (
                <p className="notice">仅留存回执，不改变已交付版本。</p>
            )}
            {open &&
                item.canPublish &&
                !required &&
                userId !== grant.authorId && (
                    <p className="meta">等待授权人核对发布回执。</p>
                )}
            {open &&
                item.canPublish &&
                (required || userId === grant.authorId) && (
                    <Form
                        key={grant.receipts.length}
                        className="stack"
                        replacesForms
                        submit={reconcile ? "确认对账结果" : "记录发布回执"}
                        onSubmit={(data) =>
                            send({
                                type: "recordPublish",
                                approvalId: grant.id,
                                candidateId: grant.candidateId,
                                digest: grant.digest,
                                target: grant.target,
                                outcome: data.get("outcome") as
                                    | "success"
                                    | "failed"
                                    | "unknown",
                                identifier: String(data.get("identifier")),
                                evidence: String(data.get("evidence")),
                                reconcile,
                            })
                        }
                    >
                        {!required && (
                            <label className="check">
                                <input
                                    type="checkbox"
                                    checked={historical}
                                    onChange={(e) =>
                                        setHistorical(e.target.checked)
                                    }
                                />
                                签署依据复核失败，仅补录历史结果
                            </label>
                        )}
                        <label>
                            发布结果
                            <select
                                key={String(reconcile)}
                                name="outcome"
                                defaultValue=""
                                required
                            >
                                <option value="" disabled>
                                    请选择
                                </option>
                                <option value="success">成功</option>
                                <option value="failed">失败</option>
                                {!reconcile && (
                                    <option value="unknown">
                                        未知，待对账
                                    </option>
                                )}
                            </select>
                        </label>
                        <label>
                            回执标识
                            <input
                                name="identifier"
                                required
                                maxLength={300}
                                defaultValue={original}
                                readOnly={!!original}
                            />
                        </label>
                        <label>
                            核对依据
                            <textarea
                                name="evidence"
                                rows={2}
                                required
                                maxLength={100000}
                            />
                        </label>
                    </Form>
                )}
        </div>
    );
}

export function Publications(
    props: StandardProps & { agreement?: Agreement; linkedId?: string },
) {
    const { item, send, agreement } = props;
    const latest = item.candidates.at(-1);
    const signed = item.rounds.find(
        (r) =>
            r.roundId === item.roundId &&
            r.candidateId === latest?.id &&
            r.agreementId === agreement?.id &&
            r.status === "signed",
    );
    const { expired, invalidated } = useExceptionWindow(item, signed);
    const target = agreement?.snapshot.publishTarget;
    const pending = item.publications.find(
        (p) => p.status === "pending" || p.status === "unknown",
    );
    const recordedSuccess =
        signed &&
        item.publications.some(
            (p) =>
                p.roundId === signed.roundId &&
                (p.recovered?.outcome === "success" ||
                    p.receipts.some(
                        (receipt) => receipt.outcome === "success",
                    )),
        );
    const recognized =
        !pending &&
        latest &&
        latest.id === item.acceptedId &&
        latest.id === item.candidateId &&
        latest.agreementId === agreement?.id &&
        item.status === "working" &&
        target &&
        item.deliveredId !== latest.id;
    const ready = recognized && signed && !recordedSuccess;
    if (!item.publications.length && !recognized) return null;
    const recent = pending ?? item.publications.at(-1);
    function publication(grant: Grant) {
        const candidate = item.candidates.find(
            (c) => c.id === grant.candidateId,
        )!;
        return (
            <Publication
                key={grant.id}
                {...props}
                grant={grant}
                candidate={candidate}
            />
        );
    }
    return (
        <section className="stack" aria-label="发布与回执">
            <h3>发布与回执</h3>
            {recent && publication(recent)}
            {item.publications.length > 1 && (
                <details
                    open={
                        !!props.linkedId &&
                        item.publications.some(
                            (grant) =>
                                grant !== recent &&
                                grant.candidateId === props.linkedId,
                        )
                    }
                >
                    <summary>
                        以往发布与回执 · {item.publications.length - 1}
                    </summary>
                    {item.publications.map(
                        (grant) => grant !== recent && publication(grant),
                    )}
                </details>
            )}
            {recognized && !ready && (
                <p className="notice">
                    {recordedSuccess
                        ? "本轮已记录成功回执，不可重复发布。"
                        : "原签署轮次已失效。"}
                    请执行人恢复为新候选或提交新版本，重新验证和签署。
                </p>
            )}
            {ready &&
                (expired || invalidated ? (
                    <p className="notice">
                        {invalidated
                            ? "恢复前的例外已失效，请重新提交和验证。"
                            : "签署依据中的例外已到期，请重新提交和核对。"}
                    </p>
                ) : item.canPublish ? (
                    <details key={item.publications.length}>
                        <summary>授权发布 V{latest.version}</summary>
                        <Form
                            className="stack"
                            replacesForms
                            submit={`确认授权发布 V${latest.version}`}
                            onSubmit={(data) =>
                                send({
                                    type: "approvePublish",
                                    roundId: signed.roundId,
                                    candidateId: latest.id,
                                    digest: latest.digest,
                                    target,
                                    expiresAt: new Date(
                                        String(data.get("expiresAt")),
                                    ).toISOString(),
                                })
                            }
                        >
                            <p>
                                仅授权本次人工发布至 {target}
                                。系统不连接外部目标，核对成功回执后才记为已交付。
                            </p>
                            <p className="meta">候选摘要：{latest.digest}</p>
                            <label>
                                授权截止（本地时间，最长 24 小时）
                                <input
                                    type="datetime-local"
                                    step="1"
                                    name="expiresAt"
                                    required
                                />
                            </label>
                        </Form>
                    </details>
                ) : (
                    <p>等待有权人员单独授权发布 V{latest.version}。</p>
                ))}
        </section>
    );
}

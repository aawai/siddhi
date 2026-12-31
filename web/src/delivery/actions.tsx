import { useState } from "react";
import type { StandardProps } from "../items/standard.ts";
import { Dialog, Form } from "../ui.tsx";

type Item = StandardProps["item"];
type Send = StandardProps["send"];
type Agreement = Item["agreements"][number];

export function SubmitCandidate({
    agreement,
    version,
    send,
    decisions,
}: {
    agreement: Agreement;
    version: number;
    send: Send;
    decisions: Map<string, string>;
}) {
    const { decisionIds } = agreement.snapshot;
    return (
        <Form
            replacesForms
            submit={`提交候选 V${version}`}
            onSubmit={(data) =>
                send({
                    type: "submit",
                    agreementId: agreement.id,
                    body: String(data.get("body")),
                    implementations: decisionIds.map((decisionId) => ({
                        decisionId,
                        change: String(data.get(`change-${decisionId}`)),
                        evidence: String(data.get(`proof-${decisionId}`)),
                    })),
                })
            }
        >
            <label>
                候选正文
                <textarea name="body" rows={5} required maxLength={100000} />
            </label>
            {decisionIds.map((id, i) => (
                <div key={id} className="delivery-receipt">
                    <p className="prose-text">
                        <strong>决定 {i + 1}：</strong>
                        {decisions.get(id)}
                    </p>
                    <label>
                        改动位置 {i + 1}
                        <input
                            name={`change-${id}`}
                            required
                            maxLength={100000}
                        />
                    </label>
                    <label>
                        落地证据 {i + 1}
                        <textarea
                            name={`proof-${id}`}
                            rows={2}
                            required
                            maxLength={100000}
                        />
                    </label>
                </div>
            ))}
        </Form>
    );
}

export function Verify({
    send,
    candidateId,
    condition,
    label,
}: {
    send: Send;
    candidateId: string;
    condition: Agreement["conditions"][number];
    label: string;
}) {
    return (
        <Form
            className="delivery-verify"
            submit={`记录 ${label}`}
            onSubmit={(data) =>
                send({
                    type: "verify",
                    candidateId,
                    conditionId: condition.id,
                    conditionRevision: condition.revision,
                    verdict: data.get("verdict") as "pass" | "fail",
                    body: String(data.get("body")),
                })
            }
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
                <textarea name="body" rows={1} required maxLength={100000} />
            </label>
        </Form>
    );
}

export function Sign({
    round,
    version,
    send,
}: {
    round: Item["rounds"][number];
    version: number;
    send: Send;
}) {
    const [returning, setReturning] = useState(false);
    const { roundId, candidateId, agreementId, evidence } = round;
    const baseline = { roundId, candidateId, agreementId, evidence };
    return (
        <div className="stack">
            <div className="row wrap">
                <Form
                    replacesForms
                    submit={`验收通过 V${version}`}
                    onSubmit={() => send({ type: "accept", baseline })}
                />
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
                        })
                    }
                >
                    <label>
                        退回理由
                        <textarea name="reason" required maxLength={100000} />
                    </label>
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

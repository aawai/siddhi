import { useState } from "react";
import type { StandardProps } from "../items/standard.ts";
import { MaterialEditor, type Manifest } from "./materials.tsx";
import { Dialog, Form } from "../ui.tsx";

type Item = StandardProps["item"];
type Send = StandardProps["send"];
type Agreement = Item["agreements"][number];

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
    const [base, setBase] = useState<Item["candidates"][number]>();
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
                    attachmentIds: materials.attachmentIds,
                    sources: materials.sources,
                    gitRevisionId: materials.git?.id,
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
            {!!item.candidates.length && (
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
            <div className="stack" key={generation}>
                {base && (
                    <p className="meta">
                        已沿用 V{base.version}，请核对内容和材料后提交。
                    </p>
                )}
                <label>
                    候选正文
                    <textarea
                        name="body"
                        defaultValue={base?.body}
                        rows={5}
                        required
                        maxLength={100000}
                    />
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
                                defaultValue={
                                    base?.implementations.find(
                                        (r) => r.decisionId === id,
                                    )?.change
                                }
                                required
                                maxLength={100000}
                            />
                        </label>
                        <label>
                            落地证据 {i + 1}
                            <textarea
                                name={`proof-${id}`}
                                defaultValue={
                                    base?.implementations.find(
                                        (r) => r.decisionId === id,
                                    )?.evidence
                                }
                                rows={2}
                                required
                                maxLength={100000}
                            />
                        </label>
                    </div>
                ))}
                {base && (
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
                <MaterialEditor
                    item={item}
                    value={materials}
                    change={setMaterials}
                />
            </div>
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

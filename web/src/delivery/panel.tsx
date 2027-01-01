import { useState } from "react";
import { activeRevisionScope } from "../../../shared/items.ts";
import { useRouterState } from "@tanstack/react-router";
import { decisionText } from "./decision-fields.tsx";
import { canCommand } from "../../../shared/transitions.ts";
import { deliveryBlock, type StandardProps } from "../items/standard.ts";
import { Form } from "../ui.tsx";
import { Abandon, Sign, SubmitCandidate, RevisionScope } from "./actions.tsx";
import { Files, useCandidateFiles } from "./materials.tsx";
import { Publications } from "./approvals.tsx";
import { Version } from "./version.tsx";
import "./panel.css";

export function Delivery(props: StandardProps) {
    const { item, send, userId, person, members } = props;
    const { files, error } = useCandidateFiles(item);
    const [showHistory, setShowHistory] = useState(false);
    const hash = useRouterState({ select: (s) => s.location.hash });
    const linkedId = hash.startsWith("candidate-")
        ? hash.slice("candidate-".length)
        : undefined;
    const active = item.agreements.find(
        (a) => a.id === item.agreementId && a.status === "active",
    );
    const latest = item.candidates.at(-1);
    if (!active && !latest) return null;

    const decisions = decisionText(item);
    const accepted = item.candidates.find((c) => c.id === item.acceptedId);
    const delivered = item.candidates.find((c) => c.id === item.deliveredId);
    const published = item.candidates.find((c) => c.id === item.publishedId);
    function basis(candidate: NonNullable<typeof latest>) {
        return (
            "A" +
            item.agreements.find((a) => a.id === candidate.agreementId)!.version
        );
    }
    const editable = canCommand(item.status, "submit");
    const waiting =
        active && editable ? deliveryBlock(item, active, members) : null;
    const agreement = editable && !waiting ? active : undefined;
    const executor = agreement?.snapshot.assigneeId === userId;
    const signers = agreement
        ? [agreement.acceptorId, ...(agreement.snapshot.signerIds ?? [])]
        : [];
    const acceptor = signers.includes(userId);
    const verifier = agreement?.snapshot.verifierId;
    const canVerify = verifier ? verifier === userId : executor || acceptor;
    const candidate =
        latest &&
        latest.id === item.candidateId &&
        (latest.status === "submitted" || latest.status === "review")
            ? latest
            : undefined;
    const current =
        candidate && candidate.agreementId === agreement?.id
            ? candidate
            : undefined;
    const abandon = candidate &&
        userId === item.assigneeId &&
        canCommand(item.status, "abandon") && (
            <Abandon candidate={candidate} send={send} />
        );
    const submitted =
        current?.status === "submitted" && canCommand(item.status, "verify");
    const pending =
        current?.status === "review" &&
        canCommand(item.status, "accept") &&
        item.rounds.find(
            (r) =>
                r.roundId === item.roundId &&
                r.status === "pending" &&
                r.agreementId === agreement?.id &&
                r.candidateId === current.id,
        );
    const version = (latest?.version ?? 0) + 1;
    const editor = agreement && executor && (
        <SubmitCandidate
            key={`${agreement.id}:${version}:${activeRevisionScope(item)?.id ?? ""}`}
            item={item}
            agreement={agreement}
            version={version}
            send={send}
            decisions={decisions}
        />
    );
    return (
        <Files value={files}>
            <section className="stack delivery-panel" aria-label="交付与验收">
                <h2>交付与验收</h2>
                {error && (
                    <p className="notice" role="alert">
                        附件读取失败：{error}
                    </p>
                )}
                {latest && (
                    <section aria-label="交付版本" className="delivery-facts">
                        <p>
                            最新候选 <strong>V{latest.version}</strong> ·{" "}
                            {basis(latest)}
                            {latest.status === "review" && " · 待验收"}
                        </p>
                        <p>
                            最近认可{" "}
                            {accepted ? (
                                <>
                                    <strong>V{accepted.version}</strong> ·{" "}
                                    {basis(accepted)}
                                </>
                            ) : (
                                "暂无"
                            )}
                        </p>
                        <p>
                            实际交付{" "}
                            {delivered ? (
                                <>
                                    <strong>V{delivered.version}</strong> ·{" "}
                                    {basis(delivered)}
                                </>
                            ) : (
                                "暂无"
                            )}
                        </p>
                        {(published ||
                            active?.snapshot.endpoint === "publish") && (
                            <p>
                                已发布{" "}
                                {published ? (
                                    <>
                                        <strong>V{published.version}</strong> ·{" "}
                                        {basis(published)}
                                    </>
                                ) : (
                                    "暂无"
                                )}
                            </p>
                        )}
                    </section>
                )}
                {accepted && accepted.id === delivered?.id ? (
                    <strong className="delivery-signed">
                        已签署并交付 V{accepted.version}
                    </strong>
                ) : (
                    <>
                        {accepted && <p>已认可 V{accepted.version}</p>}
                        {delivered && <p>已交付 V{delivered.version}</p>}
                    </>
                )}
                {latest && accepted && accepted.id !== latest.id && (
                    <p>最新候选 V{latest.version} 尚未验收通过。</p>
                )}
                {waiting && <p className="muted">{waiting}</p>}
                <Publications
                    {...props}
                    agreement={agreement}
                    linkedId={linkedId}
                />
                {submitted && verifier && (
                    <p>
                        独立验证人：{person(verifier)}
                        。仅本人可记录人工验证结果。
                    </p>
                )}
                {latest && (
                    <Version
                        key={latest.id}
                        item={item}
                        person={person}
                        candidate={latest}
                        risk={submitted ? { userId, send } : undefined}
                        decisions={decisions}
                        verify={submitted && canVerify ? send : undefined}
                    />
                )}
                {current &&
                    submitted &&
                    (executor || userId === item.ownerId) && (
                        <Form
                            key={item.evidence.at(-1)?.id}
                            replacesForms
                            submit={`送验 V${current.version}`}
                            onSubmit={() =>
                                send({
                                    type: "requestReview",
                                    candidateId: current.id,
                                })
                            }
                        />
                    )}
                {pending &&
                    agreement &&
                    current &&
                    (acceptor &&
                    !pending.signatures.some((s) => s.signerId === userId) &&
                    !(
                        agreement.snapshot.independent &&
                        current.authorId === userId
                    ) ? (
                        <Sign
                            key={pending.roundId}
                            item={item}
                            round={pending}
                            version={current.version}
                            send={send}
                        />
                    ) : (
                        <p className="muted">
                            等待{" "}
                            {signers
                                .filter(
                                    (id) =>
                                        !pending.signatures.some(
                                            (s) => s.signerId === id,
                                        ),
                                )
                                .map(person)
                                .join("、")}{" "}
                            验收 V{current.version}。
                        </p>
                    ))}
                {agreement && (
                    <RevisionScope {...props} agreement={agreement} />
                )}
                {current && executor ? (
                    <div
                        className="delivery-replace"
                        key={"replace-" + current.id}
                    >
                        <details>
                            <summary>提交新版本 V{version}</summary>
                            <p className="meta">
                                提交后将替换 V{current.version}，
                                {pending && "本轮验收失效，"}
                                新版本需重新逐条核对。
                            </p>
                            {editor}
                        </details>
                        {abandon}
                    </div>
                ) : (
                    <>
                        {editor}
                        {abandon}
                    </>
                )}
                {agreement && !current && !executor && (
                    <p className="muted">
                        等待 {person(agreement.snapshot.assigneeId)} 提交候选 V
                        {version}。
                    </p>
                )}
                {agreement &&
                    executor &&
                    !current &&
                    !activeRevisionScope(item) &&
                    item.candidates.some(
                        (c) =>
                            c.agreementId === agreement.id &&
                            (c.status === "abandoned" ||
                                c.status === "accepted"),
                    ) && (
                        <details key={version}>
                            <summary>恢复为新候选 V{version}</summary>
                            <p className="meta">
                                按当前约定恢复原内容，保留历史。不会继承验证、例外、签署或发布授权。
                            </p>
                            <Form
                                className="stack"
                                replacesForms
                                submit={`确认恢复为 V${version}`}
                                onSubmit={(data) =>
                                    send({
                                        type: "restoreCandidate",
                                        candidateId: String(data.get("source")),
                                        agreementId: agreement.id,
                                    })
                                }
                            >
                                <label>
                                    恢复来源
                                    <select
                                        name="source"
                                        required
                                        defaultValue=""
                                    >
                                        <option value="" disabled>
                                            请选择同一约定下的版本
                                        </option>
                                        {item.candidates.map(
                                            (c) =>
                                                c.agreementId ===
                                                    agreement.id &&
                                                (c.status === "abandoned" ||
                                                    c.status ===
                                                        "accepted") && (
                                                    <option
                                                        key={c.id}
                                                        value={c.id}
                                                    >
                                                        V{c.version} ·{" "}
                                                        {c.status ===
                                                        "abandoned"
                                                            ? "已放弃"
                                                            : "已认可"}
                                                    </option>
                                                ),
                                        )}
                                    </select>
                                </label>
                            </Form>
                        </details>
                    )}
                {item.candidates.length > 1 && (
                    <details
                        onToggle={(event) =>
                            setShowHistory(event.currentTarget.open)
                        }
                    >
                        <summary>查看历史版本</summary>
                        {(showHistory ||
                            (linkedId && linkedId !== latest?.id)) &&
                            item.candidates
                                .slice(0, -1)
                                .reverse()
                                .map(
                                    (candidate) =>
                                        (showHistory ||
                                            candidate.id === linkedId) && (
                                            <Version
                                                key={candidate.id}
                                                item={item}
                                                person={person}
                                                candidate={candidate}
                                                decisions={decisions}
                                            />
                                        ),
                                )}
                    </details>
                )}
            </section>
        </Files>
    );
}

import { useState } from "react";
import { canCommand } from "../../../shared/transitions.ts";
import {
    basisMatches,
    sourceCurrent,
    type StandardProps,
} from "../items/standard.ts";
import { Form } from "../ui.tsx";
import { Abandon, Sign, SubmitCandidate } from "./actions.tsx";
import { Files, useCandidateFiles } from "./materials.tsx";
import { Version } from "./version.tsx";
import "./panel.css";

export function Delivery({
    item,
    send,
    userId,
    person,
    members,
}: StandardProps) {
    const { files, error } = useCandidateFiles(item);
    const [showHistory, setShowHistory] = useState(false);
    const active = item.agreements.find(
        (a) => a.id === item.agreementId && a.status === "active",
    );
    const latest = item.candidates.at(-1);
    if (!active && !latest) return null;

    const decisions = new Map<string, string>();
    for (const question of item.questions) {
        for (const decision of question.decisions)
            decisions.set(decision.id, decision.body);
    }
    const accepted = item.candidates.find((c) => c.id === item.acceptedId);
    const delivered = item.candidates.find((c) => c.id === item.deliveredId);
    const editable = canCommand(item.status, "submit");
    const waiting =
        !active || !editable
            ? null
            : item.agreements.some(
                    (a) => a.status === "pending" || a.status === "draft",
                )
              ? "新约定固定后再交稿。"
              : !sourceCurrent(item) || !basisMatches(item, active.snapshot)
                ? "验收依据已变化，请复核原文、决定和约定。"
                : [
                        active.snapshot.assigneeId,
                        active.acceptorId,
                        ...(active.snapshot.signerIds ?? []),
                    ].some((id) => !members.some((m) => m.id === id))
                  ? "执行人或签署人已无权限，请负责人重拟约定并重新派发。"
                  : item.assigneeId !== active.snapshot.assigneeId
                    ? `等待负责人指派 ${person(active.snapshot.assigneeId)}。`
                    : null;
    const agreement = editable && !waiting ? active : undefined;
    const executor = agreement?.snapshot.assigneeId === userId;
    const signers = agreement
        ? [agreement.acceptorId, ...(agreement.snapshot.signerIds ?? [])]
        : [];
    const acceptor = signers.includes(userId);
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
            key={`${agreement.id}:${version}`}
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
                {latest && (
                    <Version
                        key={latest.id}
                        item={item}
                        person={person}
                        candidate={latest}
                        decisions={decisions}
                        verify={
                            submitted && (executor || acceptor)
                                ? send
                                : undefined
                        }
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
                {item.candidates.length > 1 && (
                    <details
                        onToggle={(event) =>
                            setShowHistory(event.currentTarget.open)
                        }
                    >
                        <summary>查看历史版本</summary>
                        {showHistory &&
                            item.candidates
                                .slice(0, -1)
                                .reverse()
                                .map((candidate) => (
                                    <Version
                                        key={candidate.id}
                                        item={item}
                                        person={person}
                                        candidate={candidate}
                                        decisions={decisions}
                                    />
                                ))}
                    </details>
                )}
            </section>
        </Files>
    );
}

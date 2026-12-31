import { useState } from "react";
import { Compare } from "../compare.tsx";
import type { StandardProps } from "../items/standard.ts";
import { when } from "../resource.tsx";
import { Verify } from "./actions.tsx";

type Item = StandardProps["item"];
type Candidate = Item["candidates"][number];
const statuses = {
    submitted: "已提交",
    review: "待验收",
    returned: "已退回",
    abandoned: "已放弃",
    accepted: "已验收",
};
const verdicts = { pass: "通过", fail: "未通过", review: "待复核" };
const rounds = {
    pending: "待签署",
    signed: "已签署",
    returned: "已退回",
    invalidated: "已失效",
};

function Comparison({
    before,
    after,
}: {
    before: Candidate;
    after: Candidate;
}) {
    const [open, setOpen] = useState(false);
    return (
        <>
            <button
                type="button"
                aria-expanded={open}
                onClick={() => setOpen(!open)}
            >
                比较 V{before.version} 与 V{after.version}
            </button>
            {open && (
                <Compare
                    before={{ label: `V${before.version}`, text: before.body }}
                    after={{ label: `V${after.version}`, text: after.body }}
                />
            )}
        </>
    );
}

export function Version({
    item,
    person,
    candidate,
    decisions,
    verify,
}: Pick<StandardProps, "item" | "person"> & {
    candidate: Candidate;
    decisions: Map<string, string>;
    verify?: StandardProps["send"];
}) {
    const agreement = item.agreements.find(
        (a) => a.id === candidate.agreementId,
    )!;
    const before =
        candidate.parentId &&
        item.candidates.find((entry) => entry.id === candidate.parentId);
    const records = new Map<string, Item["evidence"]>();
    for (const entry of item.evidence) {
        if (entry.candidateId !== candidate.id) continue;
        const key = entry.conditionId + ":" + entry.conditionRevision;
        const group = records.get(key);
        if (group) group.push(entry);
        else records.set(key, [entry]);
    }
    const proofLabels = new Map<string, string>();
    agreement.conditions.forEach((condition, i) => {
        records
            .get(condition.id + ":" + condition.revision)
            ?.forEach((entry, j) => {
                proofLabels.set(entry.id, `AC${i + 1} 证据 ${j + 1}`);
            });
    });
    return (
        <article className="stack delivery-version">
            <div>
                <h3>
                    候选 V{candidate.version} · 约定 A{agreement.version} ·{" "}
                    {statuses[candidate.status]}
                </h3>
                <p className="meta">
                    {person(candidate.authorId)} 提交于{" "}
                    {when(candidate.createdAt)}
                </p>
            </div>
            <p className="prose-text delivery-text">{candidate.body}</p>
            {before && <Comparison before={before} after={candidate} />}
            {candidate.implementations.map(
                ({ decisionId, change, evidence }, i) => (
                    <div key={decisionId} className="delivery-receipt">
                        <p className="prose-text">
                            <a
                                href={`#decision-${decisionId}`}
                                onClick={() => {
                                    const target = document.getElementById(
                                        `decision-${decisionId}`,
                                    );
                                    const history = target?.closest("details");
                                    if (history) history.open = true;
                                    target?.focus();
                                }}
                            >
                                决定 {i + 1}
                            </a>
                            ：{decisions.get(decisionId)}
                        </p>
                        <p className="prose-text">改动位置：{change}</p>
                        <p className="prose-text">落地证据：{evidence}</p>
                    </div>
                ),
            )}
            {agreement.conditions.map((condition, i) => {
                const label = `AC${i + 1}`;
                const entries = records.get(
                    condition.id + ":" + condition.revision,
                );
                const latest = entries?.at(-1);
                return (
                    <div key={condition.id} className="stack delivery-check">
                        <div className="row wrap between">
                            <strong>
                                {label} · 修订 {condition.revision} ·{" "}
                                {condition.required ? "必需" : "可选"}
                            </strong>
                            <strong data-verdict={latest?.verdict}>
                                {latest ? verdicts[latest.verdict] : "未核对"}
                            </strong>
                        </div>
                        <p className="prose-text">{condition.body}</p>
                        {entries?.map((entry, j) => (
                            <div key={entry.id}>
                                <p className="meta">
                                    证据 {j + 1} · {verdicts[entry.verdict]} ·{" "}
                                    {person(entry.authorId)} ·{" "}
                                    {when(entry.createdAt)}
                                </p>
                                <p className="prose-text">{entry.body}</p>
                            </div>
                        ))}
                        {verify && (
                            <Verify
                                key={latest?.id}
                                label={label}
                                condition={condition}
                                candidateId={candidate.id}
                                send={verify}
                            />
                        )}
                    </div>
                );
            })}
            {item.rounds.map(
                (round, i) =>
                    round.candidateId === candidate.id && (
                        <div key={round.roundId} className="delivery-round">
                            <strong>
                                第 {i + 1} 轮验收 · V{candidate.version} ·{" "}
                                {rounds[round.status]}
                            </strong>
                            <p className="meta">
                                本轮依据：
                                {round.evidence
                                    .map((entry) => proofLabels.get(entry.id))
                                    .join("、")}
                            </p>
                            {round.signatures.map((signature) => (
                                <div key={signature.signerId}>
                                    <p>
                                        {person(signature.signerId)}{" "}
                                        {signature.verdict === "accepted"
                                            ? "签署通过"
                                            : "退回修改"}{" "}
                                        · {when(signature.createdAt)}
                                    </p>
                                    {signature.reason && (
                                        <p className="prose-text">
                                            退回理由：
                                            <span>{signature.reason}</span>
                                        </p>
                                    )}
                                </div>
                            ))}
                        </div>
                    ),
            )}
        </article>
    );
}

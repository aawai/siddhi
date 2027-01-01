import { Files, Materials, materialLines } from "./materials.tsx";
import { useContext, useState } from "react";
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

export function candidateSummary(item: Item, person: StandardProps["person"]) {
    const candidate = item.candidates.at(-1);
    if (!candidate) return [];
    const agreement = item.agreements.find(
        (a) => a.id === candidate.agreementId,
    )!;
    const lines = [
        `候选 V${candidate.version} · 约定 A${agreement.version} · ${statuses[candidate.status]}`,
        candidate.body,
        ...materialLines(candidate, []),
    ];
    candidate.implementations.forEach(({ change, evidence }, i) => {
        lines.push(
            `决定 ${i + 1} · 改动位置：${change}`,
            `落地证据：${evidence}`,
        );
    });
    const labels = new Map(
        agreement.conditions.map((c, i) => [c.id, `AC${i + 1}`]),
    );
    const counts = new Map<string, number>();
    const proofs = new Map<string, string>();
    for (const entry of item.evidence) {
        if (entry.candidateId !== candidate.id) continue;
        const n = (counts.get(entry.conditionId) ?? 0) + 1;
        counts.set(entry.conditionId, n);
        const label = `${labels.get(entry.conditionId)} 证据 ${n}`;
        proofs.set(entry.id, label);
        lines.push(
            `${label} · ${verdicts[entry.verdict]} · ${person(entry.authorId)}：${entry.body}`,
        );
    }
    item.rounds.forEach((round, i) => {
        if (round.candidateId !== candidate.id) return;
        lines.push(
            `第 ${i + 1} 轮验收 · V${candidate.version} · ${rounds[round.status]}：${round.evidence.map((e) => proofs.get(e.id)).join("、")}`,
        );
        for (const s of round.signatures)
            lines.push(
                `${person(s.signerId)} · ${s.verdict === "accepted" ? "签署通过" : `退回修改：${s.reason}`}`,
            );
    });
    return lines;
}

type Versions = {
    before: Candidate;
    after: Candidate;
    decisions: Map<string, string>;
};
function ReceiptChanges({ before, after, decisions }: Versions) {
    const previous = new Map(
        before.implementations.map((r) => [r.decisionId, r]),
    );
    const current = new Map(
        after.implementations.map((r) => [r.decisionId, r]),
    );
    function side(
        version: number,
        entry?: Candidate["implementations"][number],
    ) {
        return {
            label: `V${version} · 落地回执`,
            text: entry
                ? `改动位置：${entry.change}\n落地证据：${entry.evidence}`
                : "不含这条决定",
        };
    }
    return Array.from(
        new Set([...previous.keys(), ...current.keys()]),
        (id) => {
            const old = previous.get(id);
            const next = current.get(id);
            if (
                old?.change === next?.change &&
                old?.evidence === next?.evidence
            )
                return null;
            return (
                <section
                    key={id}
                    className="stack delivery-receipt"
                    aria-label="落地回执差异"
                >
                    <p className="prose-text">决定：{decisions.get(id)}</p>
                    <Compare
                        before={side(before.version, old)}
                        after={side(after.version, next)}
                    />
                </section>
            );
        },
    );
}
function Comparison({ before, after, decisions }: Versions) {
    const [open, setOpen] = useState(false);
    const files = useContext(Files);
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
                <>
                    <Compare
                        before={{
                            label: `V${before.version}`,
                            text: before.body,
                        }}
                        after={{ label: `V${after.version}`, text: after.body }}
                    />
                    {before.attachmentIds?.length ||
                    after.attachmentIds?.length ||
                    before.sources?.length ||
                    after.sources?.length ||
                    before.git ||
                    after.git ? (
                        <section aria-label="材料差异">
                            <Compare
                                before={{
                                    label: "V" + before.version + " · 材料",
                                    text:
                                        materialLines(before, files).join(
                                            "\n",
                                        ) || "无材料",
                                }}
                                after={{
                                    label: "V" + after.version + " · 材料",
                                    text:
                                        materialLines(after, files).join(
                                            "\n",
                                        ) || "无材料",
                                }}
                            />
                        </section>
                    ) : null}
                    <ReceiptChanges
                        before={before}
                        after={after}
                        decisions={decisions}
                    />
                </>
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
        <article
            id={`candidate-${candidate.id}`}
            tabIndex={-1}
            className="stack delivery-version"
        >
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
            <Materials candidate={candidate} itemId={item.id} />
            {before && (
                <Comparison
                    before={before}
                    after={candidate}
                    decisions={decisions}
                />
            )}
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
                const unordered =
                    latest?.itemRevision === null &&
                    entries &&
                    entries.length > 1;
                return (
                    <div key={condition.id} className="stack delivery-check">
                        <div className="row wrap between">
                            <strong>
                                {label} · 修订 {condition.revision} ·{" "}
                                {condition.required ? "必需" : "可选"}
                            </strong>
                            <strong
                                data-verdict={
                                    unordered ? "review" : latest?.verdict
                                }
                            >
                                {unordered
                                    ? "历史顺序不明"
                                    : latest
                                      ? verdicts[latest.verdict]
                                      : "未核对"}
                            </strong>
                        </div>
                        <p className="prose-text">{condition.body}</p>
                        {unordered && candidate.status === "submitted" && (
                            <p className="notice">
                                旧证据无法确定先后，请重新核对这条条件。
                            </p>
                        )}
                        {unordered && candidate.status === "review" && (
                            <p className="notice">
                                旧证据无法确定先后，请执行人重新交稿并逐条核对。
                            </p>
                        )}
                        {entries?.map((entry, j) => (
                            <div key={entry.id}>
                                <p className="meta">
                                    证据 {j + 1} · {verdicts[entry.verdict]} ·{" "}
                                    {entry.itemRevision === null &&
                                        "升级前记录 · "}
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
                            {!!agreement.snapshot.signerIds?.length && (
                                <p>
                                    会签进度：
                                    {
                                        round.signatures.filter(
                                            (s) => s.verdict === "accepted",
                                        ).length
                                    }{" "}
                                    / {agreement.snapshot.signerIds.length + 1}{" "}
                                    人通过
                                </p>
                            )}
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

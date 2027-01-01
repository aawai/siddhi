import { Files, Materials, materialLines } from "./materials.tsx";
import { useContext, useMemo, useState } from "react";
import { parseStudioCut } from "../../../shared/studio.ts";
import { CutPreview } from "../studio/preview.tsx";
import { bodySummary } from "../studio/preview-files.ts";
import { BodyComparison } from "../studio/preview-diff.tsx";
import { Compare } from "../compare.tsx";
import type { StandardProps } from "../items/standard.ts";
import { when } from "../resource.tsx";
import { Exceptions } from "./approvals.tsx";
import { ruleLabel } from "../items/verification.tsx";
import { Verify } from "./actions.tsx";
import { useVerification } from "../reviews/verification.ts";
import { PatchComparison } from "./patch-comparison.tsx";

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
        bodySummary(candidate.body),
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
            `${label} · ${verdicts[entry.verdict]} · ${entry.delegatedRunId ? "受托规则核对" : person(entry.authorId)}：${entry.body}`,
        );
    }
    for (const x of item.exceptions) {
        if (x.candidateId === candidate.id)
            lines.push(
                `${proofs.get(x.evidenceId)} · 例外：${x.reason} · 截止 ${when(x.expiresAt)} · 后续处理：${x.followUp}`,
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
function EvidenceComparison({
    item,
    person,
    before,
    after,
}: Pick<StandardProps, "item" | "person"> &
    Pick<Versions, "before" | "after">) {
    const [open, setOpen] = useState(false);
    function side(c: Candidate) {
        const agreement = item.agreements.find((a) => a.id === c.agreementId)!;
        const lines: string[] = [];
        for (const [i, condition] of agreement.conditions.entries()) {
            lines.push(
                `AC${i + 1} · 修订 ${condition.revision}：${condition.body}`,
                ruleLabel(condition, person),
            );
            const entries = item.evidence.filter(
                (e) =>
                    e.candidateId === c.id &&
                    e.conditionId === condition.id &&
                    e.conditionRevision === condition.revision,
            );
            if (!entries.length) lines.push("未核对");
            for (const e of entries) {
                lines.push(
                    `${e.delegatedRunId ? "受托规则核对" : person(e.authorId)} · ${verdicts[e.verdict]}：${e.body}`,
                );
                for (const x of item.exceptions)
                    if (x.evidenceId === e.id)
                        lines.push(
                            `例外：${x.reason} · ${person(x.authorId)} · 截止 ${when(x.expiresAt)} · 后续处理：${x.followUp}`,
                        );
            }
        }
        return {
            label: `V${c.version} · A${agreement.version} · 验证证据`,
            text: lines.join("\n"),
        };
    }
    return (
        <section aria-label="验证证据差异">
            <button
                type="button"
                aria-expanded={open}
                onClick={() => setOpen(!open)}
            >
                比较验证证据
            </button>
            {open && <Compare before={side(before)} after={side(after)} />}
        </section>
    );
}

function Comparison({
    before,
    after,
    decisions,
    item,
    person,
}: Versions & Pick<StandardProps, "item" | "person">) {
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
                    <BodyComparison
                        before={before}
                        after={after}
                        itemId={item.id}
                        files={files}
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
                    {(before.git || after.git) && (
                        <PatchComparison
                            key={before.id + after.id}
                            before={before}
                            after={after}
                            itemId={item.id}
                        />
                    )}
                    <EvidenceComparison
                        before={before}
                        after={after}
                        item={item}
                        person={person}
                    />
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
    risk,
}: Pick<StandardProps, "item" | "person"> & {
    candidate: Candidate;
    decisions: Map<string, string>;
    verify?: StandardProps["send"];
    risk?: Pick<StandardProps, "userId" | "send">;
}) {
    const agreement = item.agreements.find(
        (a) => a.id === candidate.agreementId,
    )!;
    const live =
        candidate.id === item.candidateId &&
        (candidate.status === "submitted" || candidate.status === "review");
    // Draft and pending agreements own the condition report. It cannot
    // establish eligibility for the older candidate, even after a reload.
    const proposed =
        live &&
        item.agreements.some(
            (a) =>
                a.id !== candidate.agreementId &&
                (a.status === "draft" || a.status === "pending"),
        );
    const { report, failure, refreshing, reload } = useVerification(
        item.id,
        item.revision,
        live && !proposed,
    );
    const current =
        live &&
        !proposed &&
        !refreshing &&
        !failure &&
        report?.revision === item.revision &&
        report.candidateId === candidate.id &&
        report.agreementId === candidate.agreementId;
    const files = useContext(Files);
    const cut = useMemo(() => parseStudioCut(candidate.body), [candidate.body]);
    const before =
        candidate.parentId &&
        item.candidates.find((entry) => entry.id === candidate.parentId);
    const recognized = item.candidates.find(
        (c) =>
            c.id === item.acceptedId &&
            c.version < candidate.version &&
            c !== before,
    );
    const scope = candidate.revisionScopeId
        ? item.revisionScopes.find((s) => s.id === candidate.revisionScopeId)
        : undefined;
    const sourceId = candidate.restoredFrom ?? scope?.sourceId;
    const source =
        sourceId && item.candidates.find((entry) => entry.id === sourceId);
    const prior =
        cut &&
        item.candidates.findLast(
            (entry) =>
                entry.version < candidate.version &&
                entry.agreementId === candidate.agreementId &&
                entry.status === "accepted",
        );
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
            {candidate.restoredFrom && source && (
                <p className="meta">
                    从 V{source.version} 恢复为新候选，仅沿用内容和材料。
                </p>
            )}
            {scope && source && scope.range && (
                <p className="prose-text">
                    修订依据：V{source.version} 第 {scope.range.first} 至{" "}
                    {scope.range.last} 行 · {person(scope.authorId)} 于{" "}
                    {when(scope.createdAt)} 授权：{scope.reason}
                </p>
            )}
            {cut ? (
                <>
                    <CutPreview
                        cut={cut}
                        itemId={item.id}
                        files={files}
                        attachmentIds={candidate.attachmentIds ?? []}
                    />
                    <details>
                        <summary>查看全部随附材料与摘要</summary>
                        <Materials candidate={candidate} itemId={item.id} />
                    </details>
                </>
            ) : (
                <>
                    <p className="prose-text delivery-text">{candidate.body}</p>
                    <Materials candidate={candidate} itemId={item.id} />
                </>
            )}
            {prior &&
                prior !== before &&
                prior !== recognized &&
                prior !== source && (
                    <Comparison
                        before={prior}
                        after={candidate}
                        decisions={decisions}
                        item={item}
                        person={person}
                    />
                )}
            {before && (
                <Comparison
                    item={item}
                    person={person}
                    before={before}
                    after={candidate}
                    decisions={decisions}
                />
            )}
            {source && source !== before && source !== recognized && (
                <Comparison
                    item={item}
                    person={person}
                    before={source}
                    after={candidate}
                    decisions={decisions}
                />
            )}
            {recognized && (
                <Comparison
                    before={recognized}
                    after={candidate}
                    decisions={decisions}
                    item={item}
                    person={person}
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
            {proposed && (
                <p role="status">新约定待固定，旧候选证据仅供回看。</p>
            )}
            {live && !proposed && failure && (
                <p className="notice" role="alert">
                    {failure}{" "}
                    <button type="button" onClick={reload}>
                        重新读取核验依据
                    </button>
                </p>
            )}
            {live && !proposed && !current && !failure && (
                <p role="status">
                    {refreshing
                        ? "正在读取核验依据…"
                        : "事项已更新，请检查更新后重新核对。"}
                </p>
            )}
            {agreement.conditions.map((condition, i) => {
                const label = `AC${i + 1}`;
                const entries = records.get(
                    condition.id + ":" + condition.revision,
                );
                const latest = entries?.at(-1);
                const state = current
                    ? report.checks.find(
                          (row) => row.conditionId === condition.id,
                      )?.state
                    : undefined;
                const invalidated =
                    live &&
                    latest &&
                    (proposed
                        ? "仅供回看"
                        : state === "changed"
                          ? "依赖已更新，须重验"
                          : state === "basis"
                            ? "原文或正式决定已变化，请核对约定"
                            : state === "clause"
                              ? "条款依据待复核"
                              : state === "blocked"
                                ? "依赖未就绪，暂不能核验"
                                : state === "missing" || state === "draft"
                                  ? "本版待核验"
                                  : !state
                                    ? "待核对证据有效性"
                                    : null);
                const unordered =
                    latest?.itemRevision === null &&
                    entries &&
                    entries.length > 1;
                return (
                    <div
                        key={condition.id}
                        className="stack delivery-check"
                        data-candidate-id={candidate.id}
                        data-condition-id={condition.id}
                        data-condition-revision={condition.revision}
                        tabIndex={-1}
                    >
                        <div className="row wrap between">
                            <strong>
                                {label} · 修订 {condition.revision} ·{" "}
                                {condition.required ? "必需" : "可选"}
                            </strong>
                            <strong
                                data-verdict={
                                    unordered || invalidated
                                        ? "review"
                                        : latest?.verdict
                                }
                            >
                                {unordered
                                    ? "历史顺序不明"
                                    : invalidated ||
                                      (latest
                                          ? verdicts[latest.verdict]
                                          : "未核对")}
                            </strong>
                        </div>
                        <p className="prose-text">{condition.body}</p>
                        {(condition.category ||
                            condition.match ||
                            condition.riskOwnerId) && (
                            <p className="meta prose-text">
                                {ruleLabel(condition, person)}
                            </p>
                        )}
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
                                    {invalidated || entry !== latest
                                        ? "历史证据"
                                        : "证据"}{" "}
                                    {j + 1} · {verdicts[entry.verdict]} ·{" "}
                                    {entry.itemRevision === null &&
                                        "升级前记录 · "}
                                    {entry.delegatedRunId
                                        ? "受托规则核对，不是独立人工验证"
                                        : person(entry.authorId)}{" "}
                                    · {when(entry.createdAt)}
                                </p>
                                {entry.delegatedRunId && (
                                    <p className="meta">
                                        运行：{entry.delegatedRunId}
                                    </p>
                                )}
                                <p className="prose-text">{entry.body}</p>
                            </div>
                        ))}
                        {condition.riskOwnerId && (
                            <Exceptions
                                item={item}
                                person={person}
                                candidate={candidate}
                                label={label}
                                condition={condition}
                                latest={latest}
                                submitDisabled={state !== "failed"}
                                approve={
                                    risk?.userId === condition.riskOwnerId &&
                                    !unordered
                                        ? risk.send
                                        : undefined
                                }
                            />
                        )}
                        {!proposed && verify && report && (
                            <Verify
                                report={report}
                                current={current}
                                reload={reload}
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
                                    .map(
                                        (entry) =>
                                            proofLabels.get(entry.id) +
                                            (entry.exceptionId
                                                ? "（带例外验收）"
                                                : ""),
                                    )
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

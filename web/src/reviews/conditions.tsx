import { useEffect, useState } from "react";
import { receipt, type ItemDetail } from "../../../shared/items.ts";
import {
    conditionReport,
    type ConditionReport,
} from "../../../shared/suggestions.ts";
import { ApiError, message } from "../api.ts";
import { useLogin } from "../identity/session.tsx";
import { Notice } from "../ui.tsx";
import { uuid } from "../uuid.ts";

const states = {
    draft: "待确认",
    basis: "原文或正式决定已变化，请先核对约定",
    blocked: "等待依赖就绪或恢复访问",
    clause: "先核对条款与原文权限",
    missing: "本版待核验",
    changed: "依赖已更新，须重验",
    current: "本版证据仍匹配",
    failed: "最新核验未通过",
    review: "需人工复核",
};
type Props = { item: ItemDetail; onChanged: () => Promise<void> };
export function ConditionPanel(props: Props) {
    const [open, setOpen] = useState(false);
    if (!props.item.agreements.length) return null;
    return (
        <details
            className="clause-panel"
            onToggle={(e) => {
                if (e.currentTarget === e.target) setOpen(e.currentTarget.open);
            }}
        >
            <summary>条件依赖与增量复审</summary>
            {open && (
                <Checks
                    key={`${props.item.id}:${props.item.revision}`}
                    {...props}
                />
            )}
        </details>
    );
}
function Checks({ item, onChanged }: Props) {
    const { api, session } = useLogin();
    const [report, setReport] = useState<ConditionReport>();
    const [error, setError] = useState("");
    const [reload, setReload] = useState(0);
    const [excluded, setExcluded] = useState<Set<string>>(() => new Set());
    const [busy, setBusy] = useState(false);
    const [retry, setRetry] = useState<{ suffix: string; data: object }>();
    const path = `/items/${item.id}/condition-review`;
    useEffect(() => {
        const controller = new AbortController();
        setError("");
        api.get(
            path,
            conditionReport,
            AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
        )
            .then((value) => {
                if (controller.signal.aborted) return;
                if (value.revision !== item.revision) {
                    setReport(undefined);
                    setError("事项已有更新，请刷新事项再核对。");
                    return;
                }
                setReport(value);
            })
            .catch((e) => {
                if (controller.signal.aborted) return;
                setReport(undefined);
                setError(message(e));
                if (
                    e instanceof ApiError &&
                    [401, 403, 404].includes(e.status)
                ) {
                    setRetry(undefined);
                    setExcluded(new Set());
                }
            });
        const refresh = () => setReload((n) => n + 1);
        window.addEventListener("focus", refresh);
        return () => {
            controller.abort();
            window.removeEventListener("focus", refresh);
        };
    }, [api, path, reload, item.revision, session]);
    const agreement = item.agreements.find((a) => a.id === report?.agreementId);
    const candidate = item.candidates.find(
        (c) => c.id === item.candidateId && c.agreementId === agreement?.id,
    );
    const locked = busy || !!retry || item.publicationHold;
    async function write(suffix: string, data: object) {
        setBusy(true);
        setError("");
        try {
            await api.post(path + "/" + suffix, data, receipt);
            setRetry(undefined);
            setReport(undefined);
        } catch (e) {
            if (!(e instanceof ApiError) || e.status >= 500)
                setRetry({ suffix, data });
            else {
                setRetry(undefined);
                if ([401, 403, 404, 409].includes(e.status)) {
                    setReport(undefined);
                    setExcluded(new Set());
                }
            }
            setBusy(false);
            setError(message(e));
            return;
        }
        try {
            await onChanged();
            setReload((n) => n + 1);
        } catch {
            setError("操作已保存，请刷新事项查看结果。");
        } finally {
            setBusy(false);
        }
    }
    function locate(id: string, revision: number) {
        const row = document.querySelector<HTMLElement>(
            `.delivery-check[data-candidate-id="${item.candidateId}"][data-condition-id="${id}"][data-condition-revision="${revision}"]`,
        );
        if (!row) {
            setError("请先在交付区打开当前候选，再定位核验条件。");
            return;
        }
        for (let p = row.parentElement; p; p = p.parentElement)
            if (p instanceof HTMLDetailsElement) p.open = true;
        row.focus();
        row.scrollIntoView({ block: "center" });
    }
    const independent =
        report?.checks.flatMap((check) =>
            report.dependencies
                .filter((d) => excluded.has(check.conditionId + ":" + d.id))
                .map((d) => ({
                    conditionId: check.conditionId,
                    targetId: d.id,
                })),
        ) ?? [];
    return (
        <div className="stack" aria-busy={busy}>
            <div className="row wrap">
                <button
                    type="button"
                    disabled={busy}
                    onClick={() => setReload((n) => n + 1)}
                >
                    重新核对条件
                </button>
                {retry && (
                    <button
                        type="button"
                        disabled={busy}
                        onClick={() => write(retry.suffix, retry.data)}
                    >
                        按原操作重试
                    </button>
                )}
            </div>
            {error && <Notice>{error}</Notice>}
            {!report && !error && <p role="status">核对条件与依赖中…</p>}
            {report && !agreement && <p>尚无可复审的约定。</p>}
            {report && agreement && (
                <>
                    <p>
                        约定 A{agreement.version}
                        {candidate ? ` · 候选 V${candidate.version}` : ""}
                        。送验和签署仍须核对全部必要依赖，新候选须逐项验证。
                    </p>
                    {report.editable && (
                        <p className="meta">
                            起草时默认关联全部必要子项与前置依赖。只取消与本条件无关的项目；范围确定后如需修改，请重新起草。
                        </p>
                    )}
                    {report.checks.map((check, i) => {
                        const condition = agreement.conditions.find(
                            (c) => c.id === check.conditionId,
                        );
                        if (!condition) return null;
                        const related = report.dependencies.filter(
                            (d) => !check.excluded.includes(d.id),
                        );
                        return (
                            <section key={check.conditionId} className="stack">
                                <strong>
                                    AC{i + 1} · {states[check.state]}
                                </strong>
                                <p className="prose-text">{condition.body}</p>
                                {report.editable ? (
                                    <div className="clause-list">
                                        {report.dependencies.map((d) => {
                                            const key =
                                                check.conditionId + ":" + d.id;
                                            return (
                                                <label key={key}>
                                                    <input
                                                        type="checkbox"
                                                        disabled={locked}
                                                        checked={
                                                            !excluded.has(key)
                                                        }
                                                        onChange={(e) => {
                                                            const next =
                                                                new Set(
                                                                    excluded,
                                                                );
                                                            if (
                                                                e.target.checked
                                                            )
                                                                next.delete(
                                                                    key,
                                                                );
                                                            else next.add(key);
                                                            setExcluded(next);
                                                        }}
                                                    />
                                                    关联 {d.title}
                                                </label>
                                            );
                                        })}
                                    </div>
                                ) : (
                                    <>
                                        {related.length > 0 && (
                                            <p>
                                                关联：
                                                {related
                                                    .map(
                                                        (d) =>
                                                            d.title +
                                                            (d.ready
                                                                ? ""
                                                                : "（待就绪）"),
                                                    )
                                                    .join("、")}
                                            </p>
                                        )}
                                        {!!check.excluded.length && (
                                            <p className="meta">
                                                独立于：
                                                {report.dependencies
                                                    .filter((d) =>
                                                        check.excluded.includes(
                                                            d.id,
                                                        ),
                                                    )
                                                    .map((d) => d.title)
                                                    .join("、")}
                                            </p>
                                        )}
                                    </>
                                )}
                                {candidate && (
                                    <button
                                        type="button"
                                        onClick={() =>
                                            locate(
                                                condition.id,
                                                condition.revision,
                                            )
                                        }
                                    >
                                        定位 AC{i + 1} 核验记录
                                    </button>
                                )}
                            </section>
                        );
                    })}
                    {report.editable && !!report.dependencies.length && (
                        <button
                            type="button"
                            disabled={locked || !independent.length}
                            onClick={() =>
                                write("scope", {
                                    operationId: uuid(),
                                    agreementId: agreement.id,
                                    revision: item.revision,
                                    exclusions: independent,
                                })
                            }
                        >
                            确定条件依赖范围
                        </button>
                    )}
                    {report.canRecheck && (
                        <>
                            <p>
                                当前待签轮次引用了旧依赖。开始复审将结束本轮，保留本候选未受影响的证据。重新送验后，所有签署人须重新签署。
                            </p>
                            <button
                                type="button"
                                disabled={locked}
                                onClick={() =>
                                    write("recheck", {
                                        operationId: uuid(),
                                        revision: item.revision,
                                        candidateId: item.candidateId,
                                        agreementId: agreement.id,
                                        roundId: item.roundId,
                                    })
                                }
                            >
                                结束旧轮次并开始复审
                            </button>
                        </>
                    )}
                </>
            )}
        </div>
    );
}

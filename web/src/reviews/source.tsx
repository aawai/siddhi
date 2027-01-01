import { importStatus } from "../imports/status.ts";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
    reviewContext,
    reviewReasons,
    type ReviewContext,
    type ReviewRow,
} from "../../../shared/reviews.ts";
import { useLogin } from "../identity/session.tsx";
import { ApiError, message } from "../api.ts";
import { when } from "../resource.tsx";
import { Notice } from "../ui.tsx";

const labels = {
    conflict: "标记答复冲突",
    reopen: "重新打开",
    maintain: "维持原判",
    resolved: "确认决定",
};
export function Source({
    row,
    name,
    onRevoked,
}: {
    row: ReviewRow;
    name: (id: string) => string;
    onRevoked: (itemId: string) => void;
}) {
    const { api } = useLogin();
    const { itemId, questionId, revision, sourceRevision } = row.basis;
    const [context, setContext] = useState<ReviewContext>();
    const [error, setError] = useState("");
    useEffect(() => {
        const abort = new AbortController();
        void api
            .get(
                `/items/${itemId}/reviews/${questionId}?revision=${revision}`,
                reviewContext,
                AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]),
            )
            .then(
                (data) => {
                    if (!abort.signal.aborted) setContext(data);
                },
                (reason) => {
                    if (abort.signal.aborted) return;
                    if (reason instanceof ApiError && reason.status === 404)
                        onRevoked(itemId);
                    else setError(message(reason));
                },
            );
        return () => abort.abort();
    }, [api, itemId, questionId, revision, onRevoked]);
    const { review, decision, answer, implementation } = row;
    return (
        <>
            <section>
                <h2>审核意见</h2>
                <p>{row.question}</p>
                {row.importedState && (
                    <p className="meta">
                        导入状态：{importStatus(row.importedState)}
                        ，仅作历史参考
                    </p>
                )}
                {review && review.action !== "resolved" && (
                    <p className={row.disputed ? "rd-risk" : "meta"}>
                        {labels[review.action]} · {name(review.authorId)}：
                        {review.reason}
                    </p>
                )}
            </section>
            <section tabIndex={-1} id="review-source">
                <div className="row between wrap">
                    <h2>原文对照</h2>
                    <Link to="/items/$id" params={{ id: itemId }} hash="source">
                        {row.staleSource ? "在事项中重选" : "打开事项"}
                    </Link>
                </div>
                {row.staleSource && (
                    <Notice>
                        原文已更新至修订 {row.headRevision}
                        ，下方是原选区，不可据此提交。
                    </Notice>
                )}
                {row.documentId ? (
                    <div className="rd-blocks">
                        <div className="line meta">
                            {row.documentTitle} · 修订 {sourceRevision}
                        </div>
                        {context ? (
                            context.blocks.map((block) => (
                                <div
                                    className="rd-block"
                                    key={block.ordinal}
                                    data-selected={block.selected}
                                >
                                    <span
                                        aria-label={
                                            "第 " + (block.ordinal + 1) + " 块"
                                        }
                                    >
                                        {block.ordinal + 1}
                                    </span>
                                    <p>{block.body}</p>
                                </div>
                            ))
                        ) : (
                            <blockquote>{row.quote}</blockquote>
                        )}
                    </div>
                ) : (
                    <p className="meta">此问题直接来自事项，没有文档选区。</p>
                )}
                {row.quote &&
                    context?.blocks.some(
                        (b) => b.selected && b.body !== row.quote,
                    ) && <blockquote>原选区：{row.quote}</blockquote>}
                {error && <Notice>{error}</Notice>}
            </section>
            <section>
                <h2>{row.unorderedAnswers ? "升级前答复" : "最新答复"}</h2>
                {row.unorderedAnswers ? (
                    <>
                        <p className="rd-risk">
                            升级前的答复无法确定先后，请逐条复核。
                        </p>
                        {context?.replies.map((reply) => (
                            <p key={reply.id}>
                                {name(reply.authorId)}：{reply.body}
                            </p>
                        ))}
                    </>
                ) : answer ? (
                    <>
                        <p>{answer.body}</p>
                        <p className="meta">
                            {name(answer.authorId)} · {when(answer.createdAt)}{" "}
                            {answer.sourceRevision &&
                                `· 修订 ${answer.sourceRevision}`}
                        </p>
                    </>
                ) : (
                    <p className="muted">等待 {name(row.respondentId)} 答复</p>
                )}
                <h2>上次正式决定</h2>
                {decision ? (
                    <>
                        <p>{decision.body}</p>
                        <p className="meta">
                            {name(decision.authorId)} ·{" "}
                            {when(decision.createdAt)}{" "}
                            {decision.sourceRevision &&
                                `· 修订 ${decision.sourceRevision}`}
                        </p>
                    </>
                ) : (
                    <p className="muted">尚未确认，答复不等于决定。</p>
                )}
                {decision && (
                    <>
                        <h2>落地回执</h2>
                        {implementation ? (
                            <>
                                <p>
                                    候选 V{implementation.version} ·{" "}
                                    {implementation.change}
                                </p>
                                <p>证据：{implementation.evidence}</p>
                            </>
                        ) : (
                            <p className="muted">尚无落地证据</p>
                        )}
                    </>
                )}
                <p
                    className={
                        row.staleImplementation || row.staleDecision
                            ? "rd-risk"
                            : "meta"
                    }
                >
                    {reviewReasons(row).join(" · ")}
                </p>
                {context && (
                    <details>
                        <summary>全部答复、决定与复核记录</summary>
                        {!row.unorderedAnswers &&
                            context.replies.map((r) => (
                                <p key={r.id}>
                                    {r.itemRevision === null
                                        ? "升级前答复（先后不明）"
                                        : "答复"}{" "}
                                    · {name(r.authorId)} · {when(r.createdAt)}
                                    <br />
                                    {r.body}
                                </p>
                            ))}
                        {context.decisions.map((r) => (
                            <p key={r.id}>
                                决定 · {name(r.authorId)} · {when(r.createdAt)}
                                <br />
                                {r.body}
                            </p>
                        ))}
                        {context.reviews.map((r, i) => (
                            <p key={i}>
                                {labels[r.action]} · {name(r.authorId)} ·{" "}
                                {when(r.createdAt)}
                                <br />
                                {r.reason}
                            </p>
                        ))}
                    </details>
                )}
            </section>
        </>
    );
}

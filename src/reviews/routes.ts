import { Hono } from "hono";
import type { PoolClient } from "pg";
import {
    reviewEnvelope,
    reviewEntry,
    reviewQuery,
    type ReviewEntry,
    type ReviewResult,
} from "../../shared/reviews.ts";
import { revision } from "../../shared/documents.ts";
import { authorized, input, pathId } from "../api.ts";
import type { Environment } from "../app.ts";
import { applyOnce, forbidden, invalid, Rejection } from "../write.ts";
import { getItem, authorizeItem } from "../items/store.ts";
import { executeItem } from "../items/commands.ts";
import { currentSource } from "../items/discussion.ts";
import { addComment } from "../graph/comments.ts";
import { invalidateRound } from "../delivery/review.ts";
import { indexItem } from "../search/index.ts";
import { markReview } from "./state.ts";
import { conditionRoutes } from "./conditions.ts";
import { listReviews, checkpoint, context } from "./queue.ts";

export const reviewRoutes = new Hono<Environment>();
reviewRoutes.route("/", conditionRoutes);
reviewRoutes.get("/workspaces/:id/reviews", async (c) => {
    const query = reviewQuery.safeParse(c.req.query());
    if (!query.success) invalid("复核筛选条件无效");
    return c.json(
        await authorized(c, (client, actor) =>
            listReviews(client, actor.id, pathId(c), query.data),
        ),
    );
});
reviewRoutes.get("/items/:id/reviews/:questionId", async (c) => {
    const version = revision.safeParse(Number(c.req.query("revision")));
    if (!version.success) invalid("请提供复核版本");
    return c.json(
        await authorized(c, (client, actor) =>
            context(
                client,
                actor.id,
                pathId(c),
                pathId(c, "questionId"),
                version.data,
            ),
        ),
    );
});

async function apply(
    client: PoolClient,
    actorId: string,
    entry: ReviewEntry,
    expectedRevision: number,
) {
    const { basis, action, operationId, body } = entry;
    const { itemId, questionId, predecessorId, sourceRevision } = basis;
    const item = await getItem(client, actorId, itemId, true);
    const { workspaceId } = item;
    return applyOnce(
        client,
        { workspaceId, actorId, command: "item.review", operationId },
        entry,
        (id) => authorizeItem(client, actorId, id, true),
        async () => {
            if (item.revision !== expectedRevision)
                throw new Rejection(
                    409,
                    "ITEM_STALE",
                    "事项版本已变化，请核对最新内容",
                );
            if ((await currentSource(client, item, actorId)) !== sourceRevision)
                throw new Rejection(
                    409,
                    "SOURCE_STALE",
                    "来源已更新，请在事项中重新定位原文",
                );
            const row = await checkpoint(
                client,
                actorId,
                workspaceId,
                itemId,
                questionId,
            );
            if (
                row.basis.sourceDigest !== basis.sourceDigest ||
                row.staleSource
            )
                throw new Rejection(
                    409,
                    "SOURCE_STALE",
                    "来源摘要不符，请核对原文",
                );
            if (row.basis.predecessorId !== predecessorId)
                throw new Rejection(
                    409,
                    "DECISION_STALE",
                    "上次正式决定已变化，请重新核对",
                );
            if (row.basis.digest !== basis.digest)
                throw new Rejection(
                    409,
                    "REVIEW_STALE",
                    "内容摘要不符，请重新核对问题与答复",
                );
            const command = {
                operationId,
                revision: item.revision,
                questionId,
                body,
            };
            let comment;
            if (action === "comment") {
                comment = await addComment(
                    client,
                    item,
                    actorId,
                    {
                        operationId,
                        revision: item.revision,
                        body,
                        mentions: [],
                    },
                    questionId,
                );
            } else if (action === "answer") {
                await executeItem(client, item, actorId, {
                    ...command,
                    type: "answer",
                });
            } else {
                if (actorId !== item.ownerId) forbidden();
                if (
                    (action === "decide" || action === "maintain") &&
                    row.needsAnswer
                ) {
                    if (row.disputed)
                        invalid(
                            row.review?.action === "conflict"
                                ? "答复冲突，须先追问并取得新答复"
                                : "问题已重新打开，须先取得新答复",
                        );
                    invalid(
                        row.answer || row.unorderedAnswers
                            ? "原答复基于旧原文，须先重新答复"
                            : "问题尚未答复，不能确认决定",
                    );
                }
                if (action === "decide") {
                    await executeItem(client, item, actorId, {
                        ...command,
                        type: "decide",
                        predecessorId,
                        sourceRevision,
                    });
                } else {
                    if (action === "maintain") {
                        if (!predecessorId) invalid("没有可维持的正式决定");
                        if (row.staleDecision)
                            invalid("决定基于旧原文，须重新确认决定");
                    } else {
                        if (
                            action === "conflict" &&
                            !row.answer &&
                            !row.unorderedAnswers
                        )
                            invalid("问题尚未答复，无法标记答复冲突");
                        if (row.blocking || predecessorId)
                            await invalidateRound(client, item);
                    }
                    await markReview(
                        client,
                        item,
                        actorId,
                        questionId,
                        predecessorId,
                        action,
                        body,
                    );
                }
            }
            await client.query(
                `update items set status=$2,round_id=$3,revision=revision+1,updated_at=clock_timestamp() where id=$1`,
                [itemId, item.status, item.roundId],
            );
            if (action === "decide") await indexItem(client, itemId);
            return {
                id: itemId,
                revision: item.revision + 1,
                details: {
                    ...comment,
                    action,
                    questionId,
                    predecessorId,
                    status: item.status,
                },
            };
        },
    );
}

// Keep a malformed action local to its operation. Without a valid operation ID
// the envelope itself is uncorrelatable and must be rejected before writing.
reviewRoutes.post("/reviews/batch", async (c) => {
    const { entries } = await input(c, reviewEnvelope);
    const results: ReviewResult[] = [];
    // Only contiguous, committed sibling operations can advance the expected
    // revision. Never rebase a second action on the same question implicitly.
    const advanced = new Map<
        string,
        { revision: number; questions: Set<string> }
    >();
    for (const raw of entries) {
        const parsed = reviewEntry.safeParse(raw);
        if (!parsed.success) {
            const failure = await authorized(c, async () => ({
                operationId: raw.operationId,
                ok: false as const,
                code: "INVALID_INPUT",
                message: "请核对操作内容与完整的复核依据",
            }));
            results.push(failure);
            continue;
        }
        const entry = parsed.data;
        const { operationId, basis } = entry;
        const key = basis.itemId + ":" + basis.revision;
        const prior = advanced.get(key);
        const expected =
            prior && !prior.questions.has(basis.questionId)
                ? prior.revision
                : basis.revision;
        try {
            const receipt = await authorized(c, (client, actor) =>
                apply(client, actor.id, entry, expected),
            );
            results.push({ operationId, ok: true, receipt });
            if (receipt.revision === expected + 1) {
                const questions = prior?.questions ?? new Set<string>();
                questions.add(basis.questionId);
                advanced.set(key, { revision: receipt.revision, questions });
            }
        } catch (error) {
            if (!(error instanceof Rejection) || error.status === 401)
                throw error;
            results.push({
                operationId,
                ok: false,
                code: error.code,
                message: error.message,
            });
        }
    }
    return c.json({ results });
});

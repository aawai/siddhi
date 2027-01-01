import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { Lease } from "../../shared/execution.ts";
import type { GitRevision } from "../../shared/git.ts";
import { adopt, queueRetry } from "../execution/control.ts";
import { activeLease } from "../execution/live.ts";
import { stale } from "../execution/policy.ts";
import {
    claimAction,
    sendEvent,
    type ExecutionPrincipal,
} from "../execution/service.ts";
import { load } from "../execution/store.ts";
import { commandItem } from "../items/commands.ts";
import { getItem } from "../items/store.ts";
import { fingerprint } from "../write.ts";
import { criteria, type FileResult } from "./criteria.ts";

// This is a host-only path. An external node can never turn its own submission
// or its own assertion of success into a review. Keep the whole handoff atomic.
export async function sendForReview(
    client: PoolClient,
    principal: ExecutionPrincipal,
    lease: Lease,
    revision: GitRevision,
    results: FileResult[],
    reviewed: ReadonlyMap<string, string>,
) {
    const { item, plan, run } = await activeLease(client, lease);
    if (
        !plan.hosted ||
        plan.mode !== 4 ||
        plan.shadow ||
        item.ownerId !== principal.actorId ||
        plan.hosted.delivery !== "patch"
    )
        stale();
    const checks = await criteria(client, item, plan);
    if (
        !checks.length ||
        results.length !== checks.length ||
        results.some(
            (r, i) =>
                r.conditionId !== checks[i].conditionId ||
                r.conditionRevision !== checks[i].conditionRevision ||
                r.path !== checks[i].path ||
                r.failed.length,
        )
    )
        stale();
    const implementations =
        plan.hosted.bindings?.map(({ decisionId, conditionId }) => {
            const result =
                results.find((r) => r.conditionId === conditionId) ?? stale();
            return {
                decisionId,
                change: result.path + " · " + revision.commit,
                evidence: result.proof,
            };
        }) ?? [];
    const sent = await sendEvent(client, principal, {
        ...lease,
        type: "submit",
        sequence: run.sequence + 1,
        eventId: randomUUID(),
        body:
            "目标委托 · 已按确认的文字规则自检，送交人工验收。提交：" +
            revision.commit,
        gitRevisionId: revision.id,
        attachmentIds: [],
        implementations,
    });
    if (sent.isolated || sent.state !== "submitted") stale();
    const actor = item.ownerId;
    let current = await adopt(client, actor, item.id, run.id, {
        operationId: randomUUID(),
        revision: item.revision,
    });
    const candidateId =
        (await getItem(client, actor, item.id)).candidateId ?? stale();
    for (const result of results)
        current = await commandItem(
            client,
            actor,
            item.id,
            {
                type: "verify",
                candidateId,
                operationId: randomUUID(),
                revision: current.revision,
                conditionId: result.conditionId,
                dependencyDigest: reviewed.get(result.conditionId),
                conditionRevision: result.conditionRevision,
                verdict: "pass",
                body: result.proof,
            },
            undefined,
            run.id,
        );
    await commandItem(
        client,
        actor,
        item.id,
        {
            type: "requestReview",
            candidateId,
            revision: current.revision,
            operationId: randomUUID(),
        },
        undefined,
        run.id,
    );
}

// A fresh lease and approval are mandatory, even when the model is free.
export async function correct(
    client: PoolClient,
    principal: ExecutionPrincipal,
    lease: Lease,
    reason: string,
) {
    const { item, run, plan } = await activeLease(client, lease);
    if (
        !plan.hosted ||
        plan.mode < 3 ||
        plan.shadow ||
        plan.hosted.delivery !== "patch"
    )
        stale();
    const failed = await sendEvent(client, principal, {
        ...lease,
        type: "fail",
        eventId: randomUUID(),
        sequence: run.sequence + 1,
        body: reason,
        effects: "none",
    });
    if (failed.state !== "failed") stale();
    const previous = await load(client, run.id);
    if (fingerprint(previous.action.plan) !== fingerprint(plan)) stale();
    const next = await queueRetry(client, item, previous.action, previous.run, {
        kind: "retry",
        nodeId: principal.nodeId,
        operationId: randomUUID(),
        payload: { reason },
    });
    return (
        await claimAction(client, principal, {
            actionId: lease.actionId,
            runId: next.id,
            generation: next.generation,
            authGeneration: next.authGeneration,
            operationId: randomUUID(),
        })
    ).lease;
}

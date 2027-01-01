import type { Pool, PoolClient } from "pg";
import type { z } from "zod";
import type {
    ActionPlan,
    actorQuery,
    AvailableAction,
    claim,
    ClaimReceipt,
    EventReceipt,
    Lease,
    nodePoll,
    restrictedTools,
    RunEvent,
    RunState,
    RunView,
} from "../../shared/execution.ts";
import { getItem, itemScope, type Item } from "../items/store.ts";
import { resourceAccess } from "../identity/access.ts";
import {
    fingerprint,
    invalid,
    lockOperation,
    notFound,
    Rejection,
    transaction,
} from "../write.ts";
import {
    assignedPlan,
    assignment,
    promote,
    ready,
    validateBase,
} from "./actions.ts";
import {
    capabilityFor,
    liveNode,
    type ExecutionPrincipal,
} from "./identity.ts";
import { materials, validateOutput } from "./materials.ts";
import { requireCurrentGrant } from "./revocation.ts";
import { checkAdmission, requireSettled, unsettled } from "./orders.ts";
import { stale } from "./policy.ts";
import { recordPresence, requireMethodDispatch } from "../methods/policy.ts";
import {
    active,
    expired,
    history,
    load,
    record,
    runFields,
    transition,
    type Action,
} from "./store.ts";
export { authenticateExecutor, type ExecutionPrincipal } from "./identity.ts";
export { expireRuns } from "./control.ts";

// Only sendEvent can signal a completed revocation, before writing an event
// or receipt for the rejected input. A restricted request has one operation.
class LeaseRevoked extends Rejection {}
export async function executionTransaction<T>(
    pool: Pool,
    request: (client: PoolClient) => Promise<T>,
): Promise<T> {
    const result = await transaction(pool, async (client) => {
        try {
            return await request(client);
        } catch (error) {
            if (error instanceof LeaseRevoked) return error;
            throw error;
        }
    });
    if (result instanceof LeaseRevoked) throw result;
    return result;
}

// All restricted calls (including reads) run inside a read-write transaction.
// The item serializes grants, dependency promotions, retries and human edits.
async function owned(
    client: PoolClient,
    principal: ExecutionPrincipal,
    runId: string,
) {
    const { rows } = await client.query<{ itemId: string }>(
        `select a.item_id as "itemId" from execution_runs r join execution_actions a on a.id=r.action_id where r.id=$1 and r.node_id=$2`,
        [runId, principal.nodeId],
    );
    const item = await getItem(
        client,
        principal.actorId,
        rows[0]?.itemId ?? notFound(),
        true,
    );
    const node = await liveNode(client, principal.nodeId);
    const { action, run } = await load(client, runId);
    if (
        node.actorId !== principal.actorId ||
        item.workspaceId !== node.workspaceId ||
        item.projectId !== node.projectId ||
        !node.capabilities.some(
            (c) =>
                c.key === action.plan.capability.key &&
                c.version === action.plan.capability.version,
        )
    )
        notFound();
    const plan = await assignedPlan(client, action, run);
    return { item, plan, run, action, nodeActorId: node.actorId };
}
type Bound = {
    nodeActorId: string;
    item: Item;
    plan: ActionPlan;
    run: RunView;
    action: Action;
};
function binding(action: Action, run: RunView): Lease {
    return {
        itemId: action.itemId,
        agreementId: action.plan.agreementId,
        actionId: action.id,
        runId: run.id,
        generation: run.generation,
        authGeneration:
            run.authGeneration -
            (["stopping", "stopped", "review"].includes(run.state) ? 1 : 0),
    };
}
function checkLease(bound: Bound, lease: Lease) {
    const expected = binding(bound.action, bound.run);
    if (
        lease.itemId !== expected.itemId ||
        lease.agreementId !== expected.agreementId ||
        lease.actionId !== expected.actionId ||
        lease.runId !== expected.runId ||
        lease.generation !== expected.generation ||
        lease.authGeneration !== expected.authGeneration
    )
        stale();
}
async function current(client: PoolClient, { item, plan, action, run }: Bound) {
    if (
        action.state === "ready" &&
        (
            await client.query(
                `select from execution_runs where action_id=$1 and state='queued' and deadline<=clock_timestamp()`,
                [action.id],
            )
        ).rowCount
    )
        stale();
    await validateBase(client, item, action);
    const cap = await assignment(client, item, plan);
    await requireCurrentGrant(client, run.id);
    if (!(await ready(client, item, plan))) stale();
    if (run.state === "queued") {
        if (plan.method)
            await requireMethodDispatch(
                client,
                item,
                plan,
                action.epoch,
                cap.definition,
                action.id,
            );
        await checkAdmission(
            client,
            item,
            plan,
            cap.definition,
            action.epoch,
            action.id,
        );
    }
    return cap.definition;
}
export async function authorizeRun(
    client: PoolClient,
    principal: ExecutionPrincipal,
    lease: Lease,
) {
    const bound = await owned(client, principal, lease.runId);
    checkLease(bound, lease);
    const cap = await current(client, bound);
    if (
        !active.includes(bound.run.state) ||
        bound.run.authGeneration !== lease.authGeneration ||
        (await expired(client, bound.run))
    )
        stale();
    return { ...bound, capability: cap };
}
// Lock every participating item before the node grant, including the active
// assignments inspected by a poll. A simultaneous disable takes the same order.
async function lockAssignments(
    client: PoolClient,
    principal: ExecutionPrincipal,
    activeIds?: string[],
) {
    const { rows } = await client.query<{ id: string; queued: boolean }>(
        `select r.id,r.state='queued' as queued from execution_runs r
        join execution_actions a on a.id=r.action_id join items i on i.id=a.item_id
        where r.node_id=$1 and ((r.state='queued' and a.state='ready') or
           ($2::uuid[] is not null and (r.state in ('stopping','claimed','running','waiting') or r.id=any($2))))
        order by i.id,r.id for update of i`,
        [principal.nodeId, activeIds ?? null],
    );
    await liveNode(client, principal.nodeId);
    return rows;
}
export async function listActions(
    client: PoolClient,
    principal: ExecutionPrincipal,
): Promise<AvailableAction[]> {
    const rows = await lockAssignments(client, principal);
    await recordPresence(client, principal.nodeId, principal.capabilities);
    return queuedActions(client, principal, rows);
}
async function queuedActions(
    client: PoolClient,
    principal: ExecutionPrincipal,
    rows: { id: string; queued: boolean }[],
) {
    const result: AvailableAction[] = [];
    for (const row of rows) {
        if (!row.queued) continue;
        try {
            const bound = await owned(client, principal, row.id);
            if (bound.run.state !== "queued") continue;
            await current(client, bound);
            const { title, capability, limits } = bound.plan;
            const { actionId, runId, generation, authGeneration } = binding(
                bound.action,
                bound.run,
            );
            result.push({
                title,
                capability,
                limits,
                actionId,
                runId,
                generation,
                authGeneration,
            });
        } catch (error) {
            if (!(
                error instanceof Rejection &&
                [404, 409, 422].includes(error.status)
            ))
                throw error;
        }
    }
    return result;
}
export async function pollNode(
    client: PoolClient,
    principal: ExecutionPrincipal,
    input: z.infer<typeof nodePoll>,
) {
    const rows = await lockAssignments(
        client,
        principal,
        input.active.map((l) => l.runId),
    );
    await recordPresence(client, principal.nodeId, input.capabilities);
    const actions = (await queuedActions(client, principal, rows)).filter((a) =>
        input.capabilities.some(
            (c) =>
                c.key === a.capability.key &&
                c.version === a.capability.version,
        ),
    );
    // Do not treat a client-supplied lease as proof, or let a bogus generation
    // revoke a good lease. Verify this identity's assignments in item order.
    const stop = new Set<string>();
    for (const { id, queued } of rows) {
        if (queued) continue;
        const { run, action } = await load(client, id);
        if (!active.includes(run.state)) {
            stop.add(id);
            continue;
        }
        try {
            const bound = await owned(client, principal, id);
            if (await expired(client, bound.run)) stale();
            await current(client, bound);
        } catch (error) {
            if (!(
                error instanceof Rejection &&
                [404, 409, 422].includes(error.status)
            ))
                throw error;
            await transition(client, action, run, "stopping", {
                kind: "invalidated",
            });
            stop.add(id);
        }
    }
    return { actions, stop: [...stop] };
}

async function readableRun(
    client: PoolClient,
    principal: ExecutionPrincipal,
    runId: string,
) {
    const bound = await owned(client, principal, runId);
    const { action } = bound;
    let { run } = bound;
    if (run.state === "queued") notFound();
    if (active.includes(run.state)) {
        try {
            if (await expired(client, run)) stale();
            await current(client, bound);
        } catch (error) {
            if (!(
                error instanceof Rejection &&
                [404, 409, 422].includes(error.status)
            ))
                throw error;
            run = await transition(client, action, run, "stopping", {
                kind: "invalidated",
            });
        }
    }
    return { ...bound, run };
}
// Lease renewal needs a cursor, not copies of the input documents or history.
export async function readRunStatus(
    client: PoolClient,
    principal: ExecutionPrincipal,
    runId: string,
) {
    const bound = await readableRun(client, principal, runId);
    if (
        !active.includes(bound.run.state) &&
        !["stopping", "stopped", "review"].includes(bound.run.state)
    )
        await current(client, bound);
    return bound.run;
}
export async function getRun(
    client: PoolClient,
    principal: ExecutionPrincipal,
    input: z.infer<typeof actorQuery>,
) {
    const bound = await readableRun(client, principal, input.runId);
    const { run, item, plan } = bound;
    if (["stopping", "stopped", "review"].includes(run.state))
        return {
            ...run,
            plan: null,
            events: [],
            materials: [],
            decisionIds: [],
        };
    const live = active.includes(run.state);
    if (!live) await current(client, bound);
    const decisionIds = live
        ? (
              await client.query<{ ids: string[] }>(
                  `select snapshot->'decisionIds' as ids from agreements where id=$1 and item_id=$2`,
                  [plan.agreementId, item.id],
              )
          ).rows[0].ids
        : [];
    return {
        ...run,
        decisionIds,
        plan: live ? plan : null,
        events: await history(client, run.id, input.after),
        materials: live
            ? await materials(client, principal.actorId, item, plan, true, true)
            : [],
    };
}

type ReceiptInput = z.infer<typeof restrictedTools.get_receipt>;
type Cancellation = z.infer<typeof restrictedTools.cancel_run>;
type CancelReceipt = { operationId: string; state: RunState; revision: number };
type ResourceReceipt = { operationId: string; id: string; revision: number };
type Result = ClaimReceipt | EventReceipt | CancelReceipt | ResourceReceipt;
async function receipt(
    client: PoolClient,
    principal: ExecutionPrincipal,
    operationId: string,
) {
    const { rows } = await client.query<{
        runId: string;
        digest: string;
        result: Result;
    }>(
        `select run_id as "runId",digest,result from execution_receipts where node_id=$1 and operation_id=$2`,
        [principal.nodeId, operationId],
    );
    return rows[0];
}
async function replayAccess(client: PoolClient, bound: Bound, result: Result) {
    if ("lease" in result) {
        await current(client, bound);
        return;
    }
    // Event acknowledgements carry no material or lease. Check historical
    // material access and participant rights, not the current document head.
    if (bound.action.actorId !== bound.item.ownerId) notFound();
    await resourceAccess(
        client,
        itemScope(bound.item),
        bound.action.actorId,
        true,
    );
    const { rows } = await client.query<{
        assigneeId: string;
        acceptorId: string;
        signerIds: string[] | null;
    }>(
        `select snapshot->>'assigneeId' as "assigneeId",acceptor_id as "acceptorId",snapshot->'signerIds' as "signerIds" from agreements where id=$1 and item_id=$2`,
        [bound.plan.agreementId, bound.item.id],
    );
    const agreement = rows[0] ?? notFound();
    for (const actor of new Set([
        agreement.assigneeId,
        agreement.acceptorId,
        ...(agreement.signerIds ?? []),
    ]))
        await resourceAccess(client, itemScope(bound.item), actor, true);
    await capabilityFor(client, bound.item.workspaceId, bound.plan.capability);
    await materials(
        client,
        bound.item.ownerId,
        bound.item,
        bound.plan,
        true,
        false,
        true,
    );
    if (bound.item.ownerId !== bound.nodeActorId)
        await materials(
            client,
            bound.nodeActorId,
            bound.item,
            bound.plan,
            true,
            false,
            true,
        );
}
export async function getReceipt(
    client: PoolClient,
    principal: ExecutionPrincipal,
    input: ReceiptInput,
) {
    const prior =
        (await receipt(
            client,
            principal,
            "eventId" in input ? input.eventId : input.operationId,
        )) ?? notFound();
    if ("eventId" in prior.result !== "eventId" in input) notFound();
    const bound = await owned(client, principal, prior.runId);
    await replayAccess(client, bound, prior.result);
    return prior.result;
}
async function once<T extends Result>(
    client: PoolClient,
    principal: ExecutionPrincipal,
    input: RunEvent | Cancellation | z.infer<typeof claim>,
    apply: (bound: Bound) => Promise<T>,
): Promise<T> {
    return nodeReceiptOnce(client, principal, input.runId, input, async () =>
        apply(await owned(client, principal, input.runId)),
    );
}

// All node writes share one operation namespace, including resource proposals.
export async function nodeReceiptOnce<T extends Result>(
    client: PoolClient,
    principal: ExecutionPrincipal,
    runId: string,
    input: { operationId: string } | { eventId: string },
    apply: () => Promise<T>,
): Promise<T> {
    const operationId = "eventId" in input ? input.eventId : input.operationId;
    const { nodeId, workspaceId } = principal;
    await lockOperation(client, {
        workspaceId,
        actorId: nodeId,
        operationId,
        command: "execution.node",
    });
    const digest = fingerprint(input);
    const prior = await receipt(client, principal, operationId);
    if (prior) {
        const bound = await owned(client, principal, prior.runId);
        await replayAccess(client, bound, prior.result);
        if (prior.digest !== digest)
            throw new Rejection(
                409,
                "IDEMPOTENCY_CONFLICT",
                "此执行编号已用于其他内容",
            );
        // The canonical request includes the operation-specific strict shape.
        return prior.result as T;
    }
    const result = await apply();
    await client.query(
        `insert into execution_receipts(node_id,operation_id,run_id,digest,result) values($1,$2,$3,$4,$5)`,
        [nodeId, operationId, runId, digest, result],
    );
    return result;
}
export function claimAction(
    client: PoolClient,
    principal: ExecutionPrincipal,
    input: z.infer<typeof claim>,
) {
    return once<ClaimReceipt>(client, principal, input, async (bound) => {
        const { action, run, plan } = bound;
        if (
            run.state !== "queued" ||
            action.state !== "ready" ||
            input.actionId !== action.id ||
            input.generation !== run.generation ||
            input.authGeneration !== run.authGeneration
        )
            stale();
        await current(client, bound);
        const next = await transition(client, action, run, "claimed", {
            kind: "claim",
            nodeId: principal.nodeId,
            operationId: input.operationId,
        });
        return {
            lease: binding(action, next),
            expiresAt: next.expiresAt!,
            plan,
        };
    });
}
export function cancelRun(
    client: PoolClient,
    principal: ExecutionPrincipal,
    input: Cancellation,
) {
    return once<CancelReceipt>(client, principal, input, async (bound) => {
        checkLease(bound, input);
        const { run, action } = bound;
        if (!active.includes(run.state)) stale();
        const next = await transition(client, action, run, "stopping", {
            kind: "cancel",
            nodeId: principal.nodeId,
            operationId: input.operationId,
            payload: { reason: input.reason },
        });
        return {
            operationId: input.operationId,
            state: next.state,
            revision: next.revision,
        };
    });
}
export function sendEvent(
    client: PoolClient,
    principal: ExecutionPrincipal,
    input: RunEvent,
) {
    return once<EventReceipt>(client, principal, input, async (bound) => {
        checkLease(bound, input);
        const { action, item, plan } = bound;
        let { run } = bound;
        const { eventId, sequence, type } = input;
        const entry = {
            kind: type,
            nodeId: principal.nodeId,
            operationId: eventId,
            payload: input,
            sequence,
        };
        if (
            sequence !== run.sequence + 1 ||
            run.state === "queued" ||
            run.deadline === null
        )
            stale();
        let isolated = false;
        if (type === "stopped") {
            if (
                run.state !== "stopping" ||
                run.authGeneration !== input.authGeneration + 1
            )
                stale();
            run = await transition(
                client,
                action,
                run,
                input.effects === "none" && !(await unsettled(client, run.id))
                    ? "stopped"
                    : "review",
                entry,
            );
            if (run.state === "stopped") await promote(client, item);
        } else {
            let cap;
            if (active.includes(run.state)) {
                try {
                    if (await expired(client, run)) stale();
                    cap = await current(client, bound);
                } catch (error) {
                    if (!(
                        error instanceof Rejection &&
                        [404, 409, 422].includes(error.status)
                    ))
                        throw error;
                    run = await transition(client, action, run, "stopping", {
                        kind: "invalidated",
                    });
                    if (type !== "submit")
                        throw new LeaseRevoked(
                            409,
                            "EXECUTION_STALE",
                            "执行授权已撤销，请停止并核对本次尝试",
                        );
                }
            }
            if (!cap) {
                if (
                    type !== "submit" ||
                    !["stopping", "stopped", "review", "failed"].includes(
                        run.state,
                    )
                )
                    stale();
                isolated = true;
                // Only consume the sender sequence. A newer attempt may own
                // the action; no change to the action or write authorization.
                const advanced = await client.query<RunView>(
                    `update execution_runs set sequence=$2,revision=revision+1 where id=$1 and revision=$3 and sequence=$2-1 returning ${runFields}`,
                    [run.id, sequence, run.revision],
                );
                run = advanced.rows[0] ?? stale();
                await record(client, action, run, { ...entry, isolated });
            } else {
                if (run.authGeneration !== input.authGeneration) stale();
                if (
                    run.state === "waiting"
                        ? type !== "heartbeat" &&
                          type !== "fail" &&
                          (type !== "continue" || !run.answered)
                        : type === "continue"
                )
                    invalid("须等待负责人答复并由原执行身份继续");
                if (type === "submit") await requireSettled(client, run.id);
                if (type === "submit" || type === "progress")
                    await validateOutput(client, item, plan, cap, input);
                const state: RunState =
                    type === "submit"
                        ? "submitted"
                        : type === "fail"
                          ? input.effects === "none" &&
                            !(await unsettled(client, run.id))
                              ? "failed"
                              : "review"
                          : type === "ask"
                            ? "waiting"
                            : type === "heartbeat"
                              ? run.state
                              : "running";
                run = await transition(client, action, run, state, entry);
                if (state === "submitted" || state === "failed")
                    await promote(client, item);
            }
        }
        return {
            eventId,
            sequence,
            state: run.state,
            revision: run.revision,
            isolated,
            expiresAt: run.expiresAt,
        };
    });
}

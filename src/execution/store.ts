import type { PoolClient } from "pg";
import type {
    ActionPlan,
    ActionState,
    ExecutionEvent,
    RunState,
    RunView,
} from "../../shared/execution.ts";
import { afterCommit, audit, notFound } from "../write.ts";
import { discardPart } from "../attachments/files.ts";
import { fileCleanup } from "../database/target.ts";
import { modelGate } from "../models/gate.ts";
import { stale } from "./policy.ts";

export type Action = {
    id: string;
    workspaceId: string;
    actorId: string;
    itemId: string;
    candidateId: string | null;
    plan: ActionPlan;
    state: ActionState;
    revision: number;
    epoch: number;
};
export const actionFields = `a.id,a.workspace_id as "workspaceId",a.actor_id as "actorId",a.item_id as "itemId",a.candidate_id as "candidateId",a.plan,a.state,a.revision,a.epoch`;
export const runFields = `id,action_id as "actionId",node_id as "nodeId",state,revision,sequence,generation,auth_generation as "authGeneration",to_json(expires_at) as "expiresAt",to_json(deadline) as deadline,answered`;
export const active = ["claimed", "running", "waiting"];
export async function load(client: PoolClient, runId: string) {
    const { rows } = await client.query<Action>(
        `select ${actionFields} from execution_actions a join execution_runs r on r.action_id=a.id where r.id=$1`,
        [runId],
    );
    const action = rows[0] ?? notFound();
    const result = await client.query<RunView>(
        `select ${runFields} from execution_runs where id=$1`,
        [runId],
    );
    return { action, run: result.rows[0] };
}
export async function history(
    client: PoolClient,
    runId: string,
    after = 0,
    browser = false,
) {
    const { rows } = await client.query<ExecutionEvent>(
        `select id,revision,kind,payload,isolated,to_json(created_at) as "createdAt"
        ${
            browser
                ? `,case when e.kind='submit' and not e.isolated then (
            select json_build_object('id',g.id,'baseline',g.baseline,'commit',g.commit_sha,'digest',g.digest)
            from execution_runs r join execution_actions a on a.id=r.action_id
            join git_revisions g on g.item_id=a.item_id and g.id=(e.payload->>'gitRevisionId')::uuid
            where r.id=e.run_id) end as git`
                : ""
        }
        from execution_events e where run_id=$1 and revision>$2::bigint and ($3 or not isolated) order by revision,id`,
        [runId, after, browser],
    );
    return rows;
}
type Entry = {
    kind: string;
    actorId?: string;
    nodeId?: string;
    operationId?: string;
    payload?: ExecutionEvent["payload"];
    isolated?: boolean;
};
export async function record(
    client: PoolClient,
    action: Action,
    run: RunView,
    entry: Entry,
) {
    await client.query(
        `insert into execution_events(run_id,actor_id,node_id,operation_id,revision,kind,payload,isolated) values($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
            run.id,
            entry.actorId,
            entry.nodeId,
            entry.operationId,
            run.revision,
            entry.kind,
            entry.payload ?? {},
            entry.isolated ?? false,
        ],
    );
    await audit(client, {
        workspaceId: action.workspaceId,
        resourceId: run.id,
        actorId: entry.actorId ?? null,
        operationId: entry.operationId,
        command: "execution." + entry.kind,
        details: {
            actionId: action.id,
            nodeId: entry.nodeId,
            revision: run.revision,
            state: run.state,
            isolated: entry.isolated ?? false,
        },
    });
}
export async function queue(
    client: PoolClient,
    action: Action,
    nodeId: string,
    generation: number,
    entry: Entry,
) {
    await client.query(
        `update execution_actions set state='ready',revision=revision+1 where id=$1 and state<>'ready'`,
        [action.id],
    );
    const { rows } = await client.query<RunView>(
        `insert into execution_runs(action_id,node_id,generation,auth_generation,state,deadline) values($1,$2,$3,$3,'queued',(select min(deadline) from execution_runs where action_id=$1)) returning ${runFields}`,
        [action.id, nodeId, generation],
    );
    await record(client, action, rows[0], entry);
    return rows[0];
}
export async function transition(
    client: PoolClient,
    action: Action,
    run: RunView,
    state: RunState,
    entry: Entry & { sequence?: number },
) {
    const claim = state === "claimed" && run.state === "queued";
    const revoke =
        state === "stopping" ||
        (state === "stopped" && run.state === "queued") ||
        (state === "review" && active.includes(run.state));
    const renew = claim || entry.kind === "heartbeat";
    // Recheck the clock inside the guarded UPDATE, including after row waits.
    const { rows } = await client.query<RunView>(
        `update execution_runs set state=$3,revision=revision+1,sequence=coalesce($4,sequence),
        auth_generation=auth_generation+$5,answered=$6,
        deadline=case when $7 then least(deadline,clock_timestamp()+make_interval(secs=>$8), (select expires_at from execution_nodes where id=$9)) else deadline end,
        expires_at=case when $10 then least(deadline,clock_timestamp()+interval '60 seconds',case when $7 then clock_timestamp()+make_interval(secs=>$8) else deadline end,(select expires_at from execution_nodes where id=$9)) when $11 then null else expires_at end
        where id=$1 and revision=$2 and ($12 or (expires_at>clock_timestamp() and deadline>clock_timestamp())) and (not $7 or deadline is null or deadline>clock_timestamp()) and (not ($7 or not $12) or exists(select from execution_nodes n join execution_actions a on a.id=execution_runs.action_id join execution_capabilities c on c.id=a.capability_id where n.id=$9 and n.disabled_at is null and n.expires_at>clock_timestamp() and c.disabled_at is null)) returning ${runFields}`,
        [
            run.id,
            run.revision,
            state,
            entry.sequence,
            revoke ? 1 : 0,
            entry.kind === "answer" ||
                (entry.kind === "heartbeat" && run.answered),
            claim,
            action.plan.limits.maxSeconds,
            run.nodeId,
            renew,
            !active.includes(state),
            state === "stopping" || !active.includes(run.state),
        ],
    );
    const next = rows[0] ?? stale();
    const updated = await client.query(
        `update execution_actions set state=$2,revision=revision+1 where id=$1 and not exists(select from execution_runs where action_id=$1 and generation>$3)`,
        [action.id, active.includes(state) ? "active" : state, run.generation],
    );
    if (!updated.rowCount) stale();
    if (active.includes(run.state) && !active.includes(state)) {
        // The UPDATE serializes with receive's row lock. Even a rolled-back
        // first chunk can leave a part on disk with received still zero.
        const { rows: cancelled } = await client.query<{
            id: string;
            generation: number;
        }>(
            `update attachments a set cancelled_at=clock_timestamp() from execution_outputs o
            where o.run_id=$1 and o.attachment_id=a.id and a.digest is null and a.cancelled_at is null
            returning a.id,a.generation`,
            [run.id],
        );
        if (cancelled.length)
            afterCommit(client, (pool) => {
                const queue = fileCleanup.get(pool)!;
                // Neither the stop receipt nor the lease clock waits for disk I/O.
                queue.pending = (queue.pending ?? Promise.resolve()).then(
                    async () => {
                        for (const { id, generation } of cancelled)
                            await discardPart(queue.root, generation, id);
                    },
                );
            });
    }
    await record(client, action, next, entry);
    if (action.plan.model && revoke && active.includes(run.state)) {
        afterCommit(client, (pool) =>
            modelGate(pool, action.workspaceId).stopRun(run.id),
        );
    }
    return next;
}
export async function expired(client: PoolClient, run: RunView) {
    if (!active.includes(run.state)) return false;
    const { rows } = await client.query<{ expired: boolean }>(
        `select expires_at<=clock_timestamp() or deadline<=clock_timestamp() as expired from execution_runs where id=$1`,
        [run.id],
    );
    return rows[0].expired;
}

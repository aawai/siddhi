import type { PoolClient } from "pg";
import type {
    ControlChange,
    ExitView,
    ModelPurpose,
    OriginGrant,
    OriginPermission,
} from "../../shared/providers.ts";
import type { DatabaseTarget } from "../database/target.ts";
import { load, transition, type Action } from "../execution/store.ts";
import { wakeWaiting } from "../execution/control.ts";
import { manage } from "../execution/identity.ts";
import { applyOnce, invalid, Rejection, transaction } from "../write.ts";

export async function requireGeneration(
    c: PoolClient,
    space: string,
    expected?: number,
) {
    const row = (
        await c.query<{ generation: number; enabled: boolean }>(
            "select generation,enabled from model_controls where workspace_id=$1",
            [space],
        )
    ).rows[0];
    if (!row?.enabled)
        throw new Rejection(
            409,
            "AI_DISABLED",
            "此空间已关闭 AI，不会发出新的请求",
        );
    if (expected !== undefined && row.generation !== expected)
        throw new Rejection(
            409,
            "AI_GENERATION",
            "AI 授权已改变，请重新核对本次调用",
        );
    return row.generation;
}
export async function origins(c: PoolClient, space: string) {
    return (
        await c.query<OriginPermission>(
            "select origin,kind,purpose,allow,plaintext from model_origins where workspace_id=$1 order by origin,kind,purpose",
            [space],
        )
    ).rows;
}
export async function recordExit(
    c: PoolClient,
    workspaceId: string,
    value: Omit<ExitView, "at">,
) {
    const { operationId, generation, providerId, purpose, event, code } = value;
    const { rowCount } = await c.query(
        `insert into model_exits(workspace_id,operation_id,generation,provider_id,purpose,event,code)
        select $1,$2,$3,$4,$5,$6,$7
        where $6::text <> 'permitted' or not exists (select from model_exits
            where workspace_id=$1 and operation_id=$2 and event='dispatched')
        on conflict do nothing`,
        [
            workspaceId,
            operationId,
            generation,
            providerId,
            purpose,
            event,
            code,
        ],
    );
    if (!rowCount)
        throw new Rejection(
            409,
            "MODEL_REPLAY",
            "此操作已提交过，请核对原记录",
        );
}
// A permitted intent is durable before request.end(). Only after handing the
// request to the transport do we add actual dispatch evidence. Observe early
// failures during the short receipt write, without waiting here for headers.
export async function witnessDispatch(
    db: DatabaseTarget,
    workspaceId: string,
    exit: Pick<
        ExitView,
        "operationId" | "providerId" | "purpose" | "generation"
    >,
    response: Promise<Response>,
    cancel: () => void,
) {
    const outcome = response.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
    );
    try {
        await transaction(db.pool, (c) =>
            recordExit(c, workspaceId, {
                ...exit,
                event: "dispatched",
                code: null,
            }),
        );
    } catch (error) {
        cancel();
        throw error;
    }
    return async () => {
        const result = await outcome;
        if ("error" in result) throw result.error;
        return result.value;
    };
}
export async function recordRefusal(
    db: DatabaseTarget,
    workspaceId: string,
    request: {
        operationId: string;
        providerId: string;
        purpose: ModelPurpose;
        generation: number;
    },
    code: string,
    permitted: boolean,
) {
    await transaction(db.pool, (c) =>
        recordExit(c, workspaceId, {
            ...request,
            event: permitted ? "cancelled" : "refused",
            code,
        }),
    );
}
export async function exits(c: PoolClient, workspaceId: string) {
    const sql = `select operation_id as "operationId",generation,provider_id as "providerId",purpose,event,code,to_json(at) as at from model_exits e where workspace_id=$1 and (event<>'permitted' or not exists(select from model_exits r where r.workspace_id=e.workspace_id and r.operation_id=e.operation_id and r.event in ('cancelled','dispatched')))`;
    const last = async (event: ExitView["event"]) =>
        (
            await c.query<ExitView>(
                sql + " and event=$2 order by id desc limit 1",
                [workspaceId, event],
            )
        ).rows[0] ?? null;
    return {
        recent: (
            await c.query<ExitView>(sql + " order by id desc limit 50", [
                workspaceId,
            ])
        ).rows,
        lastExit: await last("dispatched"),
        lastClosure: await last("disabled"),
    };
}

// Acquire item locks before modifying model rows, in the same order as a
// claim. The workspace dispatch gate prevents admission between lock and cut.
export async function lockHosted(c: PoolClient, workspaceId: string) {
    await c.query(
        `select i.id from items i where exists (select from execution_actions a
     where a.workspace_id=$1 and a.item_id=i.id and a.plan->>'executor' in ('omp','codex')
     and a.state in ('waiting','ready','active')) order by i.id for update`,
        [workspaceId],
    );
}
// A process is not 'stopped' until its sandbox has actually exited. A
// pre-claim queue, in contrast, cannot have produced an external side effect.
export async function withdraw(
    c: PoolClient,
    workspaceId: string,
    reason: "disabled" | "restart" | "settings",
    revoked: string[] = [],
) {
    const affected = await c.query<{ id: string; runId: string | null }>(
        `select a.id,r.id as "runId" from execution_actions a
    left join execution_runs r on r.action_id=a.id and r.state in ('queued','claimed','running','waiting')
    left join model_providers p on p.id=(a.plan->'model'->>'providerId')::uuid and p.workspace_id=a.workspace_id
    left join model_catalog m on m.id=(a.plan->'model'->>'modelId')::uuid and m.provider_id=p.id
    where a.workspace_id=$1 and a.plan->>'executor' in ('omp','codex') and a.state in ('waiting','ready','active')
    and ($2 or (not p.enabled or not m.enabled or p.id is null or m.id is null
          or p.revision<>(a.plan->'model'->>'providerRevision')::int or m.revision<>(a.plan->'model'->>'modelRevision')::int)
          or r.id=any($3::uuid[]))
    order by a.id`,
        [workspaceId, reason !== "settings", revoked],
    );
    const released = new Map<string, Action>();
    for (const { id, runId } of affected.rows) {
        if (!runId) {
            await c.query(
                "update execution_actions set state='stopped',revision=revision+1 where id=$1 and state='waiting'",
                [id],
            );
            continue;
        }
        const { run, action } = await load(c, runId);
        await transition(
            c,
            action,
            run,
            run.state === "queued" ? "stopped" : "stopping",
            { kind: "ai." + reason },
        );
        if (run.state === "queued") released.set(action.itemId, action);
    }
    // Wake siblings only after the entire stale batch has been withdrawn.
    for (const action of released.values()) await wakeWaiting(c, action);
}
export async function changeControl(
    c: PoolClient,
    workspaceId: string,
    actorId: string,
    input: ControlChange,
) {
    const { enabled, generation, operationId } = input;
    let changed = false;
    const receipt = await applyOnce(
        c,
        { workspaceId, actorId, operationId, command: "ai.control" },
        input,
        () => manage(c, actorId, workspaceId),
        async () => {
            await lockHosted(c, workspaceId);
            await c.query(
                "insert into model_controls(workspace_id) values($1) on conflict do nothing",
                [workspaceId],
            );
            const result = await c.query(
                "update model_controls set generation=generation+1,enabled=$3 where workspace_id=$1 and generation=$2 and enabled<>$3",
                [workspaceId, generation, enabled],
            );
            if (!result.rowCount)
                throw new Rejection(
                    409,
                    "AI_GENERATION",
                    "开关状态已改变，请刷新",
                );
            if (!enabled) await withdraw(c, workspaceId, "disabled");
            const revision = generation + 1;
            await recordExit(c, workspaceId, {
                operationId,
                event: enabled ? "enabled" : "disabled",
                generation: revision,
                code: null,
                purpose: null,
                providerId: null,
            });
            changed = true;
            return { id: workspaceId, revision, details: { enabled } };
        },
    );
    return { receipt, changed };
}
export async function grantOrigin(
    c: PoolClient,
    workspaceId: string,
    actorId: string,
    input: OriginGrant,
) {
    const { operationId, origin, kind, purpose, plaintext, allow } = input;
    if (allow && plaintext !== (new URL(origin).protocol === "http:"))
        invalid("请核对目标协议和明文传输风险");
    let changed = false;
    const receipt = await applyOnce(
        c,
        { workspaceId, actorId, command: "ai.origin", operationId },
        input,
        () => manage(c, actorId, workspaceId),
        async () => {
            await c.query(
                `insert into model_origins(workspace_id,origin,kind,purpose,plaintext,allow) values($1,$2,$3,$4,$5,$6)
        on conflict (workspace_id,origin,kind,purpose) do update set plaintext=excluded.plaintext,allow=excluded.allow`,
                [workspaceId, origin, kind, purpose, plaintext, allow],
            );
            changed = true;
            return {
                id: workspaceId,
                revision: 1,
                details: { kind, purpose, plaintext, allow },
            };
        },
    );
    return { receipt, changed };
}
export async function abandonHosted(db: DatabaseTarget) {
    await transaction(db.pool, async (c) => {
        const { rows } = await c.query<{ id: string }>(
            "select workspace_id as id from model_controls where enabled",
        );
        for (const { id } of rows) {
            await withdraw(c, id, "restart");
            await c.query(
                "update model_controls set generation=generation+1 where workspace_id=$1",
                [id],
            );
        }
    });
}

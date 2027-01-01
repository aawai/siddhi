import type { PoolClient } from "pg";
import type {
    AccountView,
    OrderView,
    Resolution,
} from "../../shared/accounts.ts";
import {
    orderIntent,
    type OrderIntent,
    type ApprovalBounds,
} from "../../shared/metering.ts";
import { consumeApproval } from "../approvals/service.ts";
import { activeLease } from "../execution/live.ts";
import { checkUsage } from "../execution/orders.ts";
import {
    applyOnce,
    audit,
    fingerprint,
    invalid,
    notFound,
    Rejection,
} from "../write.ts";
import {
    balance,
    checkLimits,
    lockBalance,
    manageAccount,
    paymentBlocked,
    type Meter,
} from "./budgets.ts";
import { appendJournal } from "./journal.ts";

const visibleFields = `id,operation_id as "operationId",run_id as "runId",project_id as "projectId",revision,state,kind,
    reserved_micros::float8 as "reservedMicros",actual_micros::float8 as "actualMicros",usage,recovered,to_json(updated_at) as "updatedAt"`;
const fields = `${visibleFields},workspace_id as "workspaceId",actor_id as "actorId",auth_generation as "authGeneration",
    request_digest as "requestDigest",fingerprint,epoch`;
type Order = OrderView & {
    actorId: string;
    workspaceId: string;
    authGeneration: number;
    requestDigest: string;
    fingerprint: string;
    epoch: number;
};
function stale(): never {
    throw new Rejection(
        409,
        "ORDER_STALE",
        "订单或参数已变，请按原操作编号核对，不要重新发送",
    );
}
async function record(client: PoolClient, db: Meter, order: Order) {
    const {
        id,
        operationId,
        workspaceId,
        projectId,
        runId,
        authGeneration,
        state,
        reservedMicros,
        actualMicros,
        requestDigest,
    } = order;
    const details = {
        runId,
        authGeneration,
        revision: order.revision,
        reservedMicros,
        actualMicros,
    };
    // Recovered orders can refer to a workspace created after the snapshot.
    // Local reconciliation must not reconstruct it or emit a business event.
    if (order.recovered)
        await client.query(
            "insert into audit(command,resource_id,operation_id,details) values ($1,$2,$3,$4)",
            ["recovery." + state, id, operationId, details],
        );
    else
        await audit(client, {
            workspaceId,
            actorId: null,
            operationId,
            command: "metering." + state,
            resourceId: id,
            details,
        });
    // Durability barrier: this is the last storage effect before commit. A
    // missing PG commit leaves extra evidence on disk and freezes further use.
    await appendJournal(client, db, {
        orderId: id,
        operationId,
        workspaceId,
        projectId,
        runId,
        authGeneration,
        state,
        reservedMicros,
        actualMicros,
        requestDigest,
    });
    return order;
}
async function authorizedIntent(
    client: PoolClient,
    db: Meter,
    input: OrderIntent,
) {
    const intent = orderIntent.parse(input);
    const { plan, item, run, action, capability } = await activeLease(
        client,
        intent,
    );
    if (db.generation !== action.epoch || run.state === "waiting") stale();
    if (
        capability.metering === "uncontrolled" ||
        // A forecast is used at admission, not a minimum price. A trusted
        // lower quote is valid, but cannot turn a paid tool into a free one.
        (intent.kind === "tool" &&
            capability.estimateMicros > 0 &&
            intent.estimateMicros === 0) ||
        !capability.permissions.includes(intent.kind) ||
        (intent.estimateMicros > 0 &&
            (capability.metering !== "gateway" ||
                (capability.lookup !== "byOperation" &&
                    intent.kind !== "model") ||
                !intent.approvalId))
    )
        invalid("本次调用没有可计量、可查单的授权");
    if (intent.kind === "model") {
        if (
            !plan.model ||
            plan.control !== "strict" ||
            intent.providerId !== plan.model.providerId ||
            fingerprint(plan.model) !== fingerprint(intent.model)
        )
            stale();
    } else {
        const cap = await client.query(
            "select from execution_actions where id=$1 and capability_id=$2",
            [action.id, intent.providerId],
        );
        if (!cap.rowCount || intent.model) stale();
    }
    const { workspaceId, projectId } = item;
    await lockBalance(client, workspaceId);
    const digest = fingerprint(intent);
    const prior = (
        await client.query<Order>(
            `select ${fields} from execution_orders where operation_id=$1 for update`,
            [intent.operationId],
        )
    ).rows[0];
    if (
        prior &&
        (prior.fingerprint !== digest ||
            prior.runId !== run.id ||
            prior.recovered ||
            prior.epoch !== db.generation)
    )
        stale();
    return {
        prior,
        intent,
        digest,
        plan,
        run,
        action,
        capability,
        workspaceId,
        projectId,
    };
}

// Only called by trusted adapters. The client cannot choose an estimate,
// price, request fingerprint or provider here. No remote call in this tx.
export async function reserveOrder(
    client: PoolClient,
    db: Meter,
    input: OrderIntent,
) {
    const { prior, intent, digest, plan, run, action, workspaceId, projectId } =
        await authorizedIntent(client, db, input);
    if (prior) return Object.assign(prior, { created: false });
    const { estimateMicros, operationId, kind, providerId, requestDigest } =
        intent;
    await checkLimits(client, db, { workspaceId, projectId }, estimateMicros);
    await checkUsage(client, action.id, plan.limits, estimateMicros);
    const { rows } = await client.query<Order>(
        `insert into execution_orders(operation_id,workspace_id,project_id,action_id,run_id,epoch,
        auth_generation,provider_id,kind,actor_id,fingerprint,request_digest,state,reserved_micros)
        select $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'reserved',$13
        from execution_runs where id=$5 and action_id=$4 and auth_generation=$7
        and state in ('claimed','running') and expires_at>clock_timestamp() and deadline>clock_timestamp()
        on conflict(operation_id) do nothing returning ${fields}`,
        [
            operationId,
            workspaceId,
            projectId,
            action.id,
            run.id,
            db.generation,
            run.authGeneration,
            providerId,
            kind,
            action.actorId,
            digest,
            requestDigest,
            estimateMicros,
        ],
    );
    return Object.assign(await record(client, db, rows[0] ?? stale()), {
        created: true,
    });
}

// Call inside the dispatch interlock, after resolving the actual endpoint and
// before handing bytes to the transport. A replay can read, but never begin.
export async function beginOrder(
    client: PoolClient,
    db: Meter,
    input: OrderIntent,
) {
    const { prior, intent, capability, plan } = await authorizedIntent(
        client,
        db,
        input,
    );
    if (!prior || prior.state !== "reserved") stale();
    if (prior.reservedMicros > 0 && (await paymentBlocked(client)))
        invalid("付费通道已冻结");
    if (intent.kind === "tool" && intent.estimateMicros > 0) {
        const { rows } = await client.query<{ bounds: ApprovalBounds }>(
            "select bounds from execution_approvals where id=$1 and run_id=$2",
            [intent.approvalId, intent.runId],
        );
        const bounds = rows[0]?.bounds ?? notFound();
        const parameters = {
            action: "paid_tool",
            quoteMicros: intent.estimateMicros,
            parametersDigest: intent.requestDigest,
        };
        if (
            bounds.action !== "paid_tool" ||
            bounds.target !== capability.key ||
            bounds.version !== fingerprint(capability) ||
            bounds.params !== fingerprint(parameters) ||
            bounds.maxMicros < intent.estimateMicros
        )
            stale();
        await consumeApproval(
            client,
            intent.approvalId!,
            bounds,
            intent.operationId,
        );
    }
    if (intent.kind === "model" && intent.estimateMicros > 0) {
        // The limited virtual grant consumes the model approval once; each
        // request must remain in its original cap, model version and lifetime.
        const result = await client.query(
            `select from execution_approvals where id=$1 and run_id=$2 and state='consumed'
            and bounds->>'action'='model' and bounds->>'params'=$3 and (bounds->>'expiresAt')::timestamptz>clock_timestamp()
            and (bounds->>'maxMicros')::bigint >= $4`,
            [
                intent.approvalId,
                intent.runId,
                fingerprint({ model: plan.model, limits: plan.limits }),
                plan.limits.budgetMicros,
            ],
        );
        if (!result.rowCount) stale();
    }
    const { rows } = await client.query<Order>(
        `update execution_orders set revision=revision+1,state='sent',dispatched_at=clock_timestamp(),updated_at=clock_timestamp()
        where id=$1 and state='reserved' and exists(select from execution_runs where id=$2 and auth_generation=$3
        and state in ('claimed','running') and expires_at>clock_timestamp() and deadline>clock_timestamp()) returning ${fields}`,
        [prior.id, prior.runId, prior.authGeneration],
    );
    return record(client, db, rows[0] ?? stale());
}
// The caller must own this particular dispatch revision. A losing concurrent
// attempt cannot release the winner's reservation or mark its result unknown.
export async function interruptOrder(
    client: PoolClient,
    db: Meter,
    order: Pick<Order, "id" | "workspaceId" | "revision">,
    submitted: boolean,
) {
    await lockBalance(client, order.workspaceId);
    const { rows } = await client.query<Order>(
        `update execution_orders set
        state=case when $3 then 'unknown' else 'released' end,
        actual_micros=case when $3 then null else 0 end,
        dispatched_at=case when $3 then dispatched_at else null end,
        proof=case when $3 then '提交或结算结果未知，须按原操作核对' else '传输前取消，未发出请求' end,
        revision=revision+1,updated_at=clock_timestamp()
        where id=$1 and revision=$2 and state in ('reserved','sent') and workspace_id=$4
        returning ` + fields,
        [order.id, order.revision, submitted, order.workspaceId],
    );
    if (rows.length) await record(client, db, rows[0]);
}

export type OrderResult = { proof: string } & (
    | {
          state: "settled";
          actualMicros: number;
          usage?: NonNullable<OrderView["usage"]>;
      }
    | { state: "released" | "unknown" }
);

// A provider receipt is still significant after takeback, expiry or shutdown.
// This path can only account for one already-known order, never start a job.
export async function finishOrder(
    client: PoolClient,
    db: Meter,
    orderId: string,
    result: OrderResult,
    expected?: number,
) {
    const scope =
        (
            await client.query<{ workspaceId: string }>(
                `select workspace_id as "workspaceId" from execution_orders where id=$1`,
                [orderId],
            )
        ).rows[0] ?? notFound();
    await lockBalance(client, scope.workspaceId);
    const current = (
        await client.query<Order>(
            `select ${fields} from execution_orders where id=$1 for update`,
            [orderId],
        )
    ).rows[0];
    const actual =
        result.state === "settled"
            ? result.actualMicros
            : result.state === "released"
              ? 0
              : null;
    if (expected !== undefined && expected !== current.revision) stale();
    if (current.state === result.state && current.actualMicros === actual)
        return current;
    if (
        current.state === "released" ||
        current.state === "settled" ||
        (current.state === "reserved" && result.state !== "released")
    )
        stale();
    if (
        !result.proof.trim() ||
        result.proof.length > 4096 ||
        (actual !== null &&
            (!Number.isSafeInteger(actual) ||
                actual < 0 ||
                actual > current.reservedMicros))
    )
        invalid("结算须提供原单依据，且不超过预留额");
    const { rows } = await client.query<Order>(
        `update execution_orders set state=$2,actual_micros=$3,proof=$4,usage=$5,revision=revision+1,updated_at=clock_timestamp() where id=$1 returning ${fields}`,
        [
            orderId,
            result.state,
            actual,
            result.proof,
            result.state === "settled" ? result.usage : null,
        ],
    );
    return record(client, db, rows[0]);
}

export async function readAccount(
    client: PoolClient,
    db: Meter,
    actorId: string,
    workspaceId: string,
    projectId: string | null,
    operationId?: string,
): Promise<AccountView> {
    const scope = { workspaceId, projectId };
    await manageAccount(client, actorId, scope, false);
    // Workspace totals include all projects, but order details stay inside the
    // selected scope. An owner cannot inspect a private item's order history.
    const orders = await client.query<OrderView>(
        `select ${visibleFields} from execution_orders o where workspace_id=$1 and project_id is not distinct from $2::uuid
        and ($3::uuid is null or operation_id=$3) and (actor_id=$4 or exists(select from execution_actions a join items i on a.item_id=i.id where a.id=o.action_id and not i.private))
        order by updated_at desc,id limit 50`,
        [workspaceId, projectId, operationId, actorId],
    );
    return {
        projectId,
        ...(await balance(client, db, scope)),
        blocked: await paymentBlocked(client),
        orders: orders.rows,
    };
}
export async function resolveOrder(
    client: PoolClient,
    db: Meter,
    actorId: string,
    workspaceId: string,
    data: Resolution,
) {
    const { orderId, operationId, proof, actualMicros, revision } = data;
    const scope = async () => {
        await manageAccount(
            client,
            actorId,
            { workspaceId, projectId: null },
            true,
        );
        const result = await client.query<{ projectId: string | null }>(
            `select project_id as "projectId" from execution_orders o where id=$1 and workspace_id=$2
            and (actor_id=$3 or exists(select from execution_actions a join items i on a.item_id=i.id where a.id=o.action_id and not i.private))`,
            [orderId, workspaceId, actorId],
        );
        await manageAccount(
            client,
            actorId,
            {
                workspaceId,
                projectId: (result.rows[0] ?? notFound()).projectId,
            },
            true,
        );
    };
    await scope();
    return applyOnce(
        client,
        { workspaceId, actorId, command: "metering.resolve", operationId },
        data,
        scope,
        async () => {
            if (data.resolution === "released" && actualMicros !== 0)
                invalid("解除预留时实际费用须为零");
            await lockBalance(client, workspaceId);
            const pending = await client.query(
                `select from execution_orders where id=$1 and
                (state='unknown' or (state='reserved' and $2='released')) for update`,
                [orderId, data.resolution],
            );
            if (!pending.rowCount) stale();
            const next = await finishOrder(
                client,
                db,
                orderId,
                { state: data.resolution, actualMicros, proof },
                revision,
            );
            return {
                id: orderId,
                revision: next.revision,
                details: { state: next.state, actualMicros },
            };
        },
    );
}

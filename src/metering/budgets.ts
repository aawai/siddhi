import type { PoolClient } from "pg";
import type { AccountView, BudgetChange } from "../../shared/accounts.ts";
import type { DatabaseTarget } from "../database/target.ts";
import { projectAccess, workspaceAccess } from "../identity/access.ts";
import {
    applyOnce,
    forbidden,
    invalid,
    notFound,
    Rejection,
} from "../write.ts";

type Scope = { workspaceId: string; projectId: string | null };
export type Meter = Pick<DatabaseTarget, "root" | "id" | "generation">;
export async function manageAccount(
    client: PoolClient,
    actorId: string,
    scope: Scope,
    lock: boolean,
) {
    const { workspaceId, projectId } = scope;
    if (
        (await workspaceAccess(client, workspaceId, actorId, lock)).role !==
        "owner"
    )
        forbidden();
    if (
        projectId &&
        (await projectAccess(client, projectId, actorId, lock)).workspaceId !==
            workspaceId
    )
        notFound();
}

// All orders, including those from different projects, compete for the same
// workspace balance. Lock before reading sums in a fresh statement. This also
// serializes creation of the first limit (zero is the default, not infinity).
export async function lockBalance(client: PoolClient, workspaceId: string) {
    await client.query(
        "select pg_advisory_xact_lock(hashtextextended('budget:'||$1,0))",
        [workspaceId],
    );
}
export async function paymentBlocked(client: PoolClient) {
    const { rows } = await client.query<{
        blocked: boolean;
    }>(`select i.safe_mode or j.blocked is not null or
        (i.generation > 1 and (e.reviewed_at is null or not coalesce(e.verified,false))) as blocked
        from installation i left join metering_journal j using(singleton)
        left join execution_recovery e on e.epoch=i.generation`);
    return rows[0].blocked;
}
export async function balance(
    client: PoolClient,
    db: Pick<Meter, "generation">,
    scope: Scope,
) {
    const { workspaceId, projectId } = scope;
    const { rows } = await client.query<
        Omit<
            AccountView,
            "orders" | "blocked" | "projectId" | "remainingMicros"
        >
    >(
        `select
        coalesce(b.revision,0) revision,
        coalesce(b.epoch<>$3,false) as "needsConfirmation",
        coalesce(case when b.epoch=$3 then b.limit_micros end,0)::float8 as "limitMicros",
        p.* from (select
            coalesce(sum(reserved_micros) filter(where state in ('reserved','sent')),0)::float8 as "reservedMicros",
            coalesce(sum(reserved_micros) filter(where state='unknown'),0)::float8 as "frozenMicros",
            coalesce(sum(actual_micros) filter(where state='settled'),0)::float8 as "settledMicros"
            from execution_orders where workspace_id=$1 and ($2::uuid is null or project_id=$2)) p
        left join execution_budgets b on b.workspace_id=$1 and b.project_id is not distinct from $2::uuid`,
        [workspaceId, projectId, db.generation],
    );
    const b = rows[0];
    return {
        ...b,
        remainingMicros: Math.max(
            0,
            b.limitMicros - b.settledMicros - b.reservedMicros - b.frozenMicros,
        ),
    };
}
export async function changeBudget(
    client: PoolClient,
    db: Meter,
    actorId: string,
    workspaceId: string,
    input: BudgetChange,
) {
    const { operationId, projectId, limitMicros, revision } = input;
    const scope = { workspaceId, projectId };
    await manageAccount(client, actorId, scope, true);
    return applyOnce(
        client,
        { actorId, workspaceId, operationId, command: "metering.budget" },
        input,
        () => manageAccount(client, actorId, scope, true),
        async () => {
            await lockBalance(client, workspaceId);
            const account = await balance(client, db, scope);
            if (revision !== account.revision)
                throw new Rejection(
                    409,
                    "BUDGET_STALE",
                    "限额已变，请刷新后重新核对",
                );
            if (
                limitMicros <
                account.reservedMicros +
                    account.frozenMicros +
                    account.settledMicros
            )
                invalid("限额不得低于已用和已预留的合计");
            const { rows } = await client.query<{
                id: string;
                revision: number;
            }>(
                `insert into execution_budgets (workspace_id,project_id,limit_micros,actor_id,epoch)
                values ($1,$2,$3,$4,$5) on conflict (workspace_id,project_id) do update set
                revision=execution_budgets.revision+1,limit_micros=excluded.limit_micros,actor_id=excluded.actor_id,
                epoch=excluded.epoch,updated_at=clock_timestamp() returning id,revision`,
                [workspaceId, projectId, limitMicros, actorId, db.generation],
            );
            return { ...rows[0], details: { projectId, limitMicros } };
        },
    );
}
export async function checkLimits(
    client: PoolClient,
    db: Pick<Meter, "generation">,
    scope: Scope,
    amount: number,
) {
    if (amount > 0 && (await paymentBlocked(client)))
        throw new Rejection(
            409,
            "PAYMENT_FROZEN",
            "外部付费已冻结，请先核对独立流水和恢复差异",
        );
    if (!amount) return;
    const space = await balance(client, db, {
        workspaceId: scope.workspaceId,
        projectId: null,
    });
    if (
        space.remainingMicros < amount ||
        (scope.projectId &&
            (await balance(client, db, scope)).remainingMicros < amount)
    )
        exhausted();
}
export function exhausted(): never {
    throw new Rejection(
        422,
        "BUDGET_EXHAUSTED",
        "剩余额度、调用次数或并发数不足",
    );
}

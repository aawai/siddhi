import type { PoolClient } from "pg";
import type { ActionPlan, Capability } from "../../shared/execution.ts";
import type { Item } from "../items/store.ts";
import { checkLimits, exhausted } from "../metering/budgets.ts";
import { invalid } from "../write.ts";

// Admission is a snapshot, not a reservation. The adapter repeats both
// checks under the workspace balance lock with the actual request estimate.
export async function checkAdmission(
    client: PoolClient,
    item: Item,
    plan: ActionPlan,
    capability: Capability,
    epoch: number,
    actionId?: string,
) {
    if (!plan.limits.maxCalls) return;
    const minimum = Math.max(
        capability.estimateMicros,
        plan.limits.budgetMicros > 0 ? 1 : 0,
    );
    await checkLimits(client, { generation: epoch }, item, minimum);
    if (actionId) await checkUsage(client, actionId, plan.limits, minimum);
}

export async function checkUsage(
    client: PoolClient,
    actionId: string,
    { budgetMicros, maxCalls, maxParallel }: ActionPlan["limits"],
    amount: number,
) {
    // Retries share one envelope. Only an undispatched release returns a call.
    const {
        rows: [usage],
    } = await client.query<{
        used: number;
        calls: number;
        parallel: number;
        frozen: boolean;
    }>(
        `select
        coalesce(sum(coalesce(actual_micros,reserved_micros)),0)::float8 as used,
        count(*) filter(where state<>'released' or dispatched_at is not null)::int as calls,
        count(*) filter(where state in ('reserved','sent'))::int as parallel,
        bool_or(state='unknown') is true as frozen from execution_orders where action_id=$1`,
        [actionId],
    );
    if (usage.frozen) invalid("请先按原操作编号核对未知订单");
    if (
        usage.used + amount > budgetMicros ||
        usage.calls >= maxCalls ||
        usage.parallel >= maxParallel
    )
        exhausted();
}

export async function unsettled(client: PoolClient, runId: string) {
    const rows = await client.query(
        "select from execution_orders where action_id=(select action_id from execution_runs where id=$1) and state in ('reserved','sent','unknown') limit 1",
        [runId],
    );
    return !!rows.rowCount;
}
export async function requireSettled(client: PoolClient, runId: string) {
    if (await unsettled(client, runId))
        invalid("本次运行仍有未核对的订单，请先核对原单");
}

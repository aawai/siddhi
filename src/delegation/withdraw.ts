import type { PoolClient } from "pg";
import { wakeWaiting } from "../execution/control.ts";
import { load, transition, type Action } from "../execution/store.ts";
import type { Target } from "./policy.ts";

// Called under the workspace dispatch gate. Like lockHosted, take item locks
// in stable order, then re-read state after any concurrent claim or finish.
export async function withdrawAbove(
    client: PoolClient,
    target: Target,
    ceiling: number,
) {
    const args = [target.workspaceId, target.projectId, target.id, ceiling];
    const affected = `a.workspace_id=$1 and a.item_id=i.id
        and ($2::uuid is null or i.project_id=$2)
        and ($3::uuid is null or i.id=$3)
        and a.state in ('waiting','ready','active') and (a.plan->>'mode')::int>$4`;
    await client.query(
        `select i.id from items i where exists (
            select from execution_actions a where ${affected}
         ) order by i.id for update`,
        args,
    );
    await client.query(
        `update execution_actions a set state='stopped',revision=a.revision+1
         from items i where ${affected} and a.state='waiting'`,
        args,
    );
    const { rows } = await client.query<{ id: string }>(
        `select r.id from execution_actions a join items i on i.id=a.item_id
         join execution_runs r on r.action_id=a.id
         where ${affected} and r.state in ('queued','claimed','running','waiting') order by a.id`,
        args,
    );
    const released = new Map<string, Action>();
    for (const { id } of rows) {
        const { action, run } = await load(client, id);
        // transition rotates the grant and interrupts the channel only after
        // commit. A live process is still unconfirmed until it actually exits.
        const queued = run.state === "queued";
        await transition(client, action, run, queued ? "stopped" : "stopping", {
            kind: "delegation.restricted",
        });
        if (queued) released.set(action.itemId, action);
    }
    for (const action of released.values()) await wakeWaiting(client, action);
}

import type { PoolClient } from "pg";
import type { Lease } from "../../shared/execution.ts";
import { getItem } from "../items/store.ts";
import { liveNode } from "./identity.ts";
import { authorizeRun } from "./service.ts";
import { load } from "./store.ts";

// Internal effects only. A lease identifies the expected attempt; it is NOT
// an authentication credential. Entry points must authorize the human or
// executor before calling. Preserve the item → node lock order on recheck.
export async function activeLease(client: PoolClient, lease: Lease) {
    const { action, run } = await load(client, lease.runId);
    await getItem(client, action.actorId, action.itemId, true);
    return authorizeRun(client, await liveNode(client, run.nodeId), lease);
}

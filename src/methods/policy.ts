import type { PoolClient } from "pg";
import type { ActionPlan, Capability } from "../../shared/execution.ts";
import { methodChannel } from "../../shared/methods.ts";
import type { Item } from "../items/store.ts";
import { openDocument } from "../documents/head.ts";
import { resourceAccess } from "../identity/access.ts";
import { invalid, notFound } from "../write.ts";
import { stale } from "../execution/policy.ts";
import { checkLimits } from "../metering/budgets.ts";

// The method never changes the document's audience or sends its contents.
// Sharing a source requires a separate, explicit material selection.
export async function source(
    client: PoolClient,
    actorId: string,
    item: Item,
    documentId: string,
    exclusive = false,
) {
    const doc = await openDocument(
        client,
        actorId,
        documentId,
        exclusive ? "access" : true,
    );
    if (
        item.private ||
        doc.private ||
        item.workspaceId !== doc.workspaceId ||
        item.projectId !== doc.projectId
    )
        notFound();
    if (!exclusive) return doc.revision;
    const locked = await client.query<{ revision: number }>(
        "select revision from documents where id=$1 and not private and workspace_id=$2 and project_id is not distinct from $3::uuid for update",
        [documentId, item.workspaceId, item.projectId],
    );
    return locked.rows[0]?.revision ?? notFound();
}

export async function requireMethod(
    client: PoolClient,
    item: Item,
    plan: ActionPlan,
    method: NonNullable<ActionPlan["method"]>,
    actionId?: string,
) {
    const ref = await client.query<{ document_id: string }>(
        "select document_id from execution_methods where id=$1 and workspace_id=$2",
        [method.id, item.workspaceId],
    );
    const documentId = ref.rows[0]?.document_id ?? notFound();
    const head = await source(client, item.ownerId, item, documentId);
    const { rows } = await client.query<{
        instructions: string;
        approved_by: string;
        maintainer_id: string;
        definition: Capability;
    }>(
        `select m.instructions,m.approved_by,m.maintainer_id,c.definition from execution_methods m join execution_capabilities c on c.id=m.capability_id cross join installation i
 where m.id=$1 and m.version=$2 and m.source_revision=$3 and m.approved_at is not null and m.epoch=i.generation and not i.safe_mode
 and not exists(select from execution_method_revocations v where v.action_id=$6)
 and c.key=$4 and c.version=$5 and c.disabled_at is null and not exists(select from execution_methods n where n.document_id=m.document_id and n.version>m.version and n.approved_at is not null) for share of m,c,i`,
        [
            method.id,
            method.version,
            head,
            plan.capability.key,
            plan.capability.version,
            actionId ?? null,
        ],
    );
    const row = rows[0] ?? stale();
    const channel = methodChannel(row.definition);
    if (
        !channel ||
        (channel === "hosted") !== !!plan.hosted ||
        (channel === "hosted" || channel === "model") !== !!plan.model ||
        !(
            plan.task === row.instructions ||
            plan.task.startsWith(row.instructions + "\n\n")
        )
    )
        stale();
    const scope = {
        workspaceId: item.workspaceId,
        projectId: item.projectId,
        private: false,
        authorId: item.ownerId,
    };
    await resourceAccess(client, scope, row.maintainer_id, true);
    await resourceAccess(client, scope, row.approved_by, true);
}

// Only authenticated pull requests are presence signals; an unexpired grant
// alone is not evidence of availability. A poll may narrow, never widen it.
export async function recordPresence(
    client: PoolClient,
    nodeId: string,
    capabilities: ActionPlan["capability"][],
) {
    await client.query(
        `insert into execution_presence(node_id,capabilities) select $1,$2::jsonb where not exists(select from execution_hosts where node_id=$1)
 on conflict(node_id) do update set capabilities=excluded.capabilities,seen_at=excluded.seen_at
 where execution_presence.seen_at < excluded.seen_at - interval '5 seconds' or execution_presence.capabilities<>excluded.capabilities`,
        [nodeId, JSON.stringify(capabilities)],
    );
}
export const recentPresence =
    "p.seen_at>clock_timestamp()-interval '90 seconds'";
export const unboundTool = "未接入受控工具适配器，不能通过普通节点派发";
export async function requireMethodDispatch(
    client: PoolClient,
    item: Item,
    plan: ActionPlan,
    generation: number,
    cap: Capability,
    actionId?: string,
) {
    if (!plan.model) {
        const present = await client.query(
            `select from execution_presence p where node_id=$1 and ${recentPresence} and capabilities @> $2::jsonb for share`,
            [plan.nodeId, JSON.stringify([plan.capability])],
        );
        if (!present.rowCount) stale();
    }
    // Selecting a method is not permission to raise either budget. The
    // metering gateway still reserves each order under its own balance lock.
    let remaining = plan.limits.budgetMicros;
    if (remaining && actionId) {
        const { rows } = await client.query<{ used: number }>(
            "select coalesce(sum(coalesce(actual_micros,reserved_micros)),0)::float8 as used from execution_orders where action_id=$1",
            [actionId],
        );
        remaining -= rows[0].used;
    }
    if (remaining > 0)
        await checkLimits(client, { generation }, item, remaining);
    // Only the hosted model gateway is wired to production order dispatch.
    // A node's own capability declaration is not a tool adapter binding.
    if (cap.permissions.includes("tool")) invalid(unboundTool);
}

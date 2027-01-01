import type { PoolClient } from "pg";
import type { Capability } from "../../shared/execution.ts";
import type {
    MethodDraft,
    MethodApproval,
    MethodReview,
} from "../../shared/methods.ts";
import { getItem, itemScope, type Item } from "../items/store.ts";
import { resourceAccess, workspaceAccess } from "../identity/access.ts";
import { applyOnce, forbidden, invalid, notFound } from "../write.ts";
import { load } from "../execution/store.ts";
import { materials } from "../execution/materials.ts";
import { stale } from "../execution/policy.ts";
import { source } from "./policy.ts";
import { methodChannel } from "../../shared/methods.ts";

async function checkCapability(
    client: PoolClient,
    item: Item,
    capabilityId: string,
) {
    const { rows } = await client.query<{ definition: Capability }>(
        "select definition from execution_capabilities where workspace_id=$1 and id=$2 and disabled_at is null for share",
        [item.workspaceId, capabilityId],
    );
    if (!methodChannel(rows[0]?.definition ?? notFound()))
        invalid("请使用支持受控交付的执行能力");
}
export async function propose(
    client: PoolClient,
    actorId: string,
    itemId: string,
    input: MethodDraft,
) {
    const item = await getItem(client, actorId, itemId, true);
    const { workspaceId } = item;
    const {
        operationId,
        documentId,
        sourceRevision,
        version,
        capabilityId,
        scope,
        instructions,
        contributorIds,
    } = input;
    const head = await source(client, actorId, item, documentId, true);
    for (const id of contributorIds)
        await resourceAccess(client, itemScope(item), id, true);
    await checkCapability(client, item, capabilityId);
    return applyOnce(
        client,
        { workspaceId, actorId, operationId, command: "method.propose" },
        { itemId, input },
        async (id) => {
            const saved = await client.query(
                "select from execution_methods m join installation i on i.generation=m.epoch where m.id=$1 and m.document_id=$2 and m.maintainer_id=$3",
                [id, documentId, actorId],
            );
            if (!saved.rowCount) notFound();
        },
        async () => {
            const { rows } = await client.query<{
                version: number;
                maintainer_id: string;
            }>(
                "select version,maintainer_id from execution_methods where document_id=$1 order by version desc limit 1",
                [documentId],
            );
            const latest = rows[0];
            if (
                head !== sourceRevision ||
                version !== (latest?.version ?? 0) + 1
            )
                stale();
            if (
                latest &&
                latest.maintainer_id !== actorId &&
                (await workspaceAccess(client, workspaceId, actorId, true))
                    .role !== "owner"
            )
                forbidden();
            const created = await client.query<{ id: string }>(
                `insert into execution_methods(workspace_id,document_id,source_revision,version,capability_id,maintainer_id,contributor_ids,scope,instructions,epoch)
 select $1,$2,$3,$4,$5,$6,$7,$8,$9,generation from installation where not safe_mode returning id`,
                [
                    workspaceId,
                    documentId,
                    sourceRevision,
                    version,
                    capabilityId,
                    actorId,
                    contributorIds,
                    scope,
                    instructions,
                ],
            );
            return {
                id: created.rows[0]?.id ?? notFound(),
                revision: version,
                details: { itemId, documentId, sourceRevision, capabilityId },
            };
        },
    );
}
export async function approve(
    client: PoolClient,
    actorId: string,
    itemId: string,
    input: MethodApproval,
) {
    const item = await getItem(client, actorId, itemId, true);
    const { workspaceId } = item;
    if (
        (await workspaceAccess(client, workspaceId, actorId, true)).role !==
        "owner"
    )
        forbidden();
    const { operationId, methodId, version } = input;
    const { rows } = await client.query<{
        document_id: string;
        capability_id: string;
        maintainer_id: string;
        contributor_ids: string[];
    }>(
        `select m.document_id,m.capability_id,m.maintainer_id,m.contributor_ids from execution_methods m join installation i on i.generation=m.epoch where m.id=$1 and m.workspace_id=$2 and not i.safe_mode`,
        [methodId, workspaceId],
    );
    const method = rows[0] ?? notFound();
    const head = await source(client, actorId, item, method.document_id, true);
    for (const id of [method.maintainer_id, ...method.contributor_ids])
        await resourceAccess(client, itemScope(item), id, true);
    await checkCapability(client, item, method.capability_id);
    return applyOnce(
        client,
        { workspaceId, actorId, operationId, command: "method.approve" },
        { itemId, input },
        async (id) => {
            if (id !== methodId) notFound();
        },
        async () => {
            const approved = await client.query(
                `update execution_methods m set approved_by=$1,approved_at=clock_timestamp() where m.id=$2 and m.version=$3 and m.source_revision=$4 and m.approved_at is null and not exists(select from execution_methods n where n.document_id=m.document_id and n.version>m.version)`,
                [actorId, methodId, version, head],
            );
            if (!approved.rowCount) stale();
            // The clock stops queued work and fences running leases. Do not take
            // other item locks while holding the method's source document lock.
            await client.query(
                `insert into execution_revocations(run_id)
 select r.id from execution_methods m join execution_actions a on (a.plan->'method'->>'id')::uuid=m.id
 join execution_runs r on r.action_id=a.id where m.document_id=$1 and m.version<$2
 and r.state in ('queued','claimed','running','waiting') order by r.id on conflict do nothing`,
                [method.document_id, version],
            );
            return {
                id: methodId,
                revision: version,
                details: { itemId, documentId: method.document_id },
            };
        },
    );
}
export async function review(
    client: PoolClient,
    actorId: string,
    itemId: string,
    input: MethodReview,
) {
    const item = await getItem(client, actorId, itemId, true);
    if (actorId !== item.ownerId) forbidden();
    const { workspaceId } = item;
    const { operationId, runId, revision, evidence, verdict } = input;
    const { action, run } = await load(client, runId);
    if (action.itemId !== itemId || !action.plan.method || action.plan.shadow)
        notFound();
    const methodId = action.plan.method.id;
    const { rows } = await client.query<{ document_id: string }>(
        "select m.document_id from execution_methods m join installation i on i.generation=m.epoch where m.id=$1 and m.epoch=$2",
        [methodId, action.epoch],
    );
    await source(client, actorId, item, rows[0]?.document_id ?? notFound());
    await materials(client, actorId, item, action.plan, true, false, true);
    return applyOnce(
        client,
        { workspaceId, actorId, operationId, command: "method.feedback" },
        { itemId, input },
        async (id) => {
            if (id !== runId) notFound();
        },
        async () => {
            if (run.revision !== revision) stale();
            if (
                run.state !== "submitted" &&
                !(run.state === "failed" && verdict === "rework")
            )
                invalid("只有实际交回的结果可评为有用；失败尝试仅可记录返工");
            const added = await client.query(
                `insert into execution_feedback(run_id,method_id,actor_id,verdict,evidence) values($1,$2,$3,$4,$5) on conflict(run_id) do nothing`,
                [runId, methodId, actorId, verdict, evidence],
            );
            if (!added.rowCount) stale();
            return {
                id: runId,
                revision,
                details: { itemId, methodId, verdict },
            };
        },
    );
}

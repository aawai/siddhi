import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { studioCapability } from "../../shared/studio.ts";
import type { PoolClient } from "pg";
import type {
    Capability,
    CapabilityView,
    ExecutionDirectory,
    ExecutorGrant,
    NodeRegistration,
    NodeView,
} from "../../shared/execution.ts";
import { workspaceAccess, projectAccess } from "../identity/access.ts";
import {
    applyOnce,
    forbidden,
    invalid,
    notFound,
    Rejection,
    sha256,
} from "../write.ts";

export type ExecutionPrincipal = Pick<
    ExecutorGrant,
    "kind" | "projectId" | "capabilities"
> & { nodeId: string; workspaceId: string; actorId: string };
const validNode = `n.disabled_at is null and n.expires_at>clock_timestamp() and n.epoch=i.generation and not i.safe_mode`;
export const issuerAccess = `exists(select from members m join accounts u on u.id=m.user_id join workspaces w on w.id=m.workspace_id
 where m.workspace_id=n.workspace_id and m.user_id=n.actor_id and m.active and u.disabled_at is null
 and (w.personal_owner is null or w.personal_owner=m.user_id)
 and (n.project_id is null or exists(select from projects p where p.id=n.project_id and p.archived_at is null and
 (not p.private or exists(select from project_members pm where pm.project_id=p.id and pm.user_id=m.user_id)))))`;
const nodeFields = `n.id as "nodeId",n.actor_id as "actorId",n.workspace_id as "workspaceId",n.project_id as "projectId",n.kind,n.capabilities`;

export async function authenticateExecutor(
    client: PoolClient,
    token: string,
): Promise<ExecutionPrincipal> {
    const { rows } = await client.query<ExecutionPrincipal>(
        `select ${nodeFields} from execution_nodes n cross join installation i where n.token_hash=$1 and not exists(select from execution_hosts h where h.node_id=n.id) and ${validNode}`,
        [sha256(token)],
    );
    if (!rows[0])
        throw new Rejection(401, "EXECUTOR_REQUIRED", "执行凭据无效或已过期");
    const node = rows[0];
    await workspaceAccess(client, node.workspaceId, node.actorId);
    if (node.projectId)
        await projectAccess(client, node.projectId, node.actorId);
    return node;
}
export async function liveNode(client: PoolClient, nodeId: string) {
    const { rows } = await client.query<
        ExecutionPrincipal & {
            hosted: "omp" | "codex" | null;
            aiGeneration: number | null;
        }
    >(
        `select ${nodeFields},h.executor as hosted,h.generation as "aiGeneration" from execution_nodes n left join execution_hosts h on h.node_id=n.id cross join installation i where n.id=$1 and ${validNode} for share of n,i`,
        [nodeId],
    );
    const node = rows[0] ?? notFound();
    await workspaceAccess(client, node.workspaceId, node.actorId, true);
    if (node.projectId)
        await projectAccess(client, node.projectId, node.actorId, true);
    return node;
}
export async function directory(
    client: PoolClient,
    actorId: string,
    workspaceId: string,
): Promise<ExecutionDirectory> {
    const { role } = await workspaceAccess(client, workspaceId, actorId);
    const capabilities = await client.query<CapabilityView>(
        `select id,definition,disabled_at is not null as disabled from execution_capabilities where workspace_id=$1 order by key,version desc`,
        [workspaceId],
    );
    const nodes = await client.query<NodeView>(
        `select n.id,n.name,n.kind,n.project_id as "projectId",n.capabilities,to_json(n.expires_at) as "expiresAt",not (${validNode} and ${issuerAccess}) as disabled,(n.disabled_at is not null or n.epoch<>i.generation) as revoked from execution_nodes n cross join installation i where n.workspace_id=$1 and not exists(select from execution_hosts h where h.node_id=n.id) and (n.project_id is null or exists(select from projects p where p.id=n.project_id and p.archived_at is null and (not p.private or exists(select from project_members m where m.project_id=p.id and m.user_id=$2)))) order by n.id desc`,
        [workspaceId, actorId],
    );
    return {
        canManage: role === "owner",
        capabilities: capabilities.rows,
        nodes: nodes.rows,
    };
}
export async function manage(
    client: PoolClient,
    actorId: string,
    workspaceId: string,
) {
    if (
        (await workspaceAccess(client, workspaceId, actorId, true)).role !==
        "owner"
    )
        forbidden();
}
function builtIn(definition: Capability) {
    if (
        definition.key === studioCapability.key &&
        !isDeepStrictEqual(definition, studioCapability)
    )
        invalid("分镜能力只能使用内置定义与版本");
}
export async function capabilityFor(
    client: PoolClient,
    workspaceId: string,
    ref: ExecutorGrant["capabilities"][number],
) {
    const { rows } = await client.query<{ id: string; definition: Capability }>(
        `select id,definition from execution_capabilities where workspace_id=$1 and key=$2 and version=$3 and disabled_at is null for share`,
        [workspaceId, ref.key, ref.version],
    );
    const cap = rows[0] ?? notFound();
    builtIn(cap.definition);
    return cap;
}
export async function register(
    client: PoolClient,
    actorId: string,
    workspaceId: string,
    input: { operationId: string; capability: Capability },
) {
    await manage(client, actorId, workspaceId);
    const { capability, operationId } = input;
    builtIn(capability);
    return applyOnce(
        client,
        { workspaceId, actorId, operationId, command: "execution.register" },
        input,
        () => manage(client, actorId, workspaceId),
        async () => {
            const { rows } = await client.query<{ id: string }>(
                `insert into execution_capabilities(workspace_id,actor_id,key,version,definition)
                 select $1,$2,$3,$4,$5 where not exists (
                     select from execution_recovery r join installation i on i.generation=r.epoch
                     cross join lateral jsonb_to_recordset(r.outcome->'registeredVersions') k(workspace_id uuid,key text,version integer)
                     where k.workspace_id=$1 and k.key=$3 and k.version=$4
                 ) on conflict do nothing returning id`,
                [
                    workspaceId,
                    actorId,
                    capability.key,
                    capability.version,
                    capability,
                ],
            );
            if (!rows[0])
                throw new Rejection(
                    409,
                    "CAPABILITY_FROZEN",
                    "此能力版本已登记，不可替换",
                );
            return { id: rows[0].id, revision: 1 };
        },
    );
}
export async function issue(
    client: PoolClient,
    actorId: string,
    workspaceId: string,
    input: ExecutorGrant,
): Promise<NodeRegistration> {
    await manage(client, actorId, workspaceId);
    if (
        input.projectId &&
        (await projectAccess(client, input.projectId, actorId, true))
            .workspaceId !== workspaceId
    )
        notFound();
    let token: string | null = null;
    const receipt = await applyOnce(
        client,
        {
            workspaceId,
            actorId,
            operationId: input.operationId,
            command: "execution.issue",
        },
        input,
        () => manage(client, actorId, workspaceId),
        async () => {
            for (const ref of input.capabilities) {
                const { definition } = await capabilityFor(
                    client,
                    workspaceId,
                    ref,
                );
                if (
                    definition.permissions.includes("model") ||
                    !definition.executors.includes(input.kind)
                )
                    invalid("能力不适用于此节点");
            }
            token = randomBytes(32).toString("base64url");
            const { rows } = await client.query<{ id: string }>(
                `insert into execution_nodes(workspace_id,project_id,actor_id,name,kind,capabilities,token_hash,epoch,expires_at)
        select $1,$2,$3,$4,$5,$6,$7,generation,$8::timestamptz from installation where not safe_mode and $8::timestamptz>clock_timestamp() and $8::timestamptz<=clock_timestamp()+interval '365 days' returning id`,
                [
                    workspaceId,
                    input.projectId,
                    actorId,
                    input.name,
                    input.kind,
                    JSON.stringify(input.capabilities),
                    sha256(token),
                    input.expiresAt,
                ],
            );
            if (!rows[0]) invalid("请选择未来 365 天内的有效期");
            return { id: rows[0].id, revision: 1 };
        },
    );
    return { ...receipt, token };
}

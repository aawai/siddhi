import type { PoolClient } from "pg";
import type {
    DocumentCommand,
    Reconciliation,
} from "../../shared/reconciliation.ts";
import { resourceAccess } from "../identity/access.ts";
import {
    fingerprint,
    lockOperation,
    notFound,
    operationKey,
    Rejection,
    replay,
    type Action,
} from "../write.ts";
import { openDocument } from "./head.ts";

type DocumentAction = Action & { command: DocumentCommand };
type Fence = {
    current: boolean;
    target_id: string | null;
    digest: string | null;
    retry_token: string | null;
};

// Both callers hold the same transaction lock as applyOnce. A check that wins
// the race must prevent a delayed POST (including an older retry) from landing.
async function readFence(
    client: PoolClient,
    action: DocumentAction,
    target: string | null,
) {
    const { rows } = await client.query<Fence>(
        `select generation=(select generation from installation) as current,target_id,digest,retry_token
         from document_write_fences where workspace_id=$1 and actor_id=$2 and command=$3 and operation_id=$4`,
        operationKey(action),
    );
    const fence = rows[0];
    if (fence && fence.target_id !== target) notFound();
    return fence;
}
function conflict(): never {
    throw new Rejection(
        409,
        "IDEMPOTENCY_CONFLICT",
        "该操作编号已用于其他内容",
    );
}
export async function permitWrite(
    client: PoolClient,
    action: DocumentAction,
    target: string | null,
    digest: string,
    retryToken?: string,
) {
    const fence = await readFence(client, action, target);
    if (!fence && retryToken === undefined) return;
    if (
        !fence?.current ||
        !fence.retry_token ||
        fence.retry_token !== retryToken
    )
        throw new Rejection(409, "WRITE_FENCED", "此请求已停止，请核对原操作");
    if (fence.digest !== digest) conflict();
}

export async function checkDocument(
    client: PoolClient,
    action: DocumentAction,
    target: string | null,
    snapshot: object | null,
): Promise<Reconciliation> {
    const { actorId, workspaceId, command } = action;
    if (command === "document.create") {
        await resourceAccess(
            client,
            {
                workspaceId,
                projectId: target,
                authorId: actorId,
                private: false,
            },
            actorId,
            true,
        );
    } else {
        const head = await openDocument(
            client,
            actorId,
            target ?? notFound(),
            "access",
        );
        if (head.workspaceId !== workspaceId) notFound();
    }
    if (!(await lockOperation(client, action, false)))
        return { state: "processing" };
    const digest = snapshot === null ? undefined : fingerprint(snapshot);
    const receipt = await replay(
        client,
        action,
        async (resource) => {
            const head = await openDocument(
                client,
                actorId,
                resource,
                "access",
            );
            if (
                head.workspaceId !== workspaceId ||
                (command === "document.create" ? head.projectId : resource) !==
                    target
            )
                notFound();
        },
        digest,
    );
    if (receipt) return { state: "committed", receipt };
    const fence = await readFence(client, action, target);
    if (fence) {
        if (!fence.current) return { state: "unknown" };
        if (fence.digest === null) return { state: "absent", retryToken: null };
        if (digest !== undefined && fence.digest !== digest) conflict();
    }
    const retryToken = digest === undefined ? null : crypto.randomUUID();
    await client.query(
        `insert into document_write_fences(workspace_id,actor_id,command,operation_id,generation,target_id,digest,retry_token)
        values($1,$2,$3,$4,(select generation from installation),$5,$6,$7)
        on conflict(workspace_id,actor_id,command,operation_id)
        do update set digest=excluded.digest,retry_token=excluded.retry_token`,
        [...operationKey(action), target, digest ?? null, retryToken],
    );
    return { state: "absent", retryToken };
}

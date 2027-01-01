import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { Receipt } from "../shared/items.ts";
import { receipt } from "../shared/items.ts";

export class Rejection extends Error {
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 503;
    readonly code: string;
    readonly details: Record<string, unknown>;
    constructor(
        status: Rejection["status"],
        code: string,
        message: string,
        details: Record<string, unknown> = {},
    ) {
        super(message);
        this.status = status;
        this.code = code;
        this.details = details;
    }
}
export function notFound(): never {
    throw new Rejection(404, "NOT_FOUND", "未找到资源");
}
export function invalid(message: string): never {
    throw new Rejection(422, "INVALID_TRANSITION", message);
}
export function forbidden(): never {
    throw new Rejection(403, "FORBIDDEN", "无权执行此操作");
}
export function sha256(value: string) {
    return createHash("sha256").update(value).digest("hex");
}
export function fingerprint(value: unknown) {
    return sha256(
        JSON.stringify(value, (_key, node) => {
            if (node && typeof node === "object" && !Array.isArray(node))
                return Object.fromEntries(
                    Object.keys(node)
                        .sort()
                        .map((key) => [key, node[key]]),
                );
            return node;
        }),
    );
}
// Local post-commit signals only; durable facts belong in the transaction.
// Lazily allocate a list for writes that actually need a process notification.
type Notice = (pool: Pool) => void;
const notices = new WeakMap<PoolClient, Notice[]>();
export function afterCommit(client: PoolClient, notify: Notice) {
    const list = notices.get(client);
    if (list) list.push(notify);
    else notices.set(client, [notify]);
}
export async function transaction<T>(
    pool: Pool,
    run: (client: PoolClient) => Promise<T>,
    readOnly = false,
): Promise<T> {
    const client = await pool.connect();
    let value: T;
    let committed: Notice[] | undefined;
    try {
        await client.query(
            readOnly
                ? "begin isolation level repeatable read read only"
                : "begin",
        );
        value = await run(client);
        const result = await client.query("commit");
        if (result.command !== "COMMIT") throw new Error("TRANSACTION_ABORTED");
        committed = notices.get(client);
    } catch (error) {
        await client.query("rollback");
        throw error;
    } finally {
        notices.delete(client);
        client.release();
    }
    if (committed) for (const notify of committed) notify(pool);
    return value;
}
export type Action = {
    actorId: string;
    workspaceId: string;
    command: string;
    operationId: string;
};
export async function audit(
    client: PoolClient,
    event: {
        actorId: string | null;
        workspaceId: string | null;
        command: string;
        resourceId: string | null;
        operationId?: string;
        details?: Record<string, unknown>;
    },
) {
    await client.query(
        "with logged as (insert into audit(workspace_id,actor_id,command,operation_id,resource_id,details) values ($1,$2,$3,$4,$5,$6) returning id) insert into outbox(audit_id,generation) select logged.id,installation.generation from logged cross join installation",
        [
            event.workspaceId,
            event.actorId,
            event.command,
            event.operationId,
            event.resourceId,
            event.details ?? {},
        ],
    );
}
export async function replay(
    client: PoolClient,
    action: Action,
    authorize: (resource: string) => Promise<void>,
    digest?: string,
) {
    const { workspaceId, actorId, command, operationId } = action;
    const result = await client.query<{
        digest: string;
        resource_id: string;
        result: Receipt;
    }>(
        "select digest,resource_id,result from receipts where workspace_id=$1 and actor_id=$2 and command=$3 and operation_id=$4",
        [workspaceId, actorId, command, operationId],
    );
    const prior = result.rows[0];
    if (!prior) return null;
    await authorize(prior.resource_id);
    if (digest !== undefined && prior.digest !== digest)
        throw new Rejection(
            409,
            "IDEMPOTENCY_CONFLICT",
            "该操作编号已用于其他内容",
        );
    return receipt.parse(prior.result);
}
export function operationKey({
    workspaceId,
    actorId,
    command,
    operationId,
}: Action) {
    return [
        workspaceId.toLowerCase(),
        actorId.toLowerCase(),
        command,
        operationId.toLowerCase(),
    ];
}

export async function lockOperation(
    client: PoolClient,
    action: Action,
    wait = true,
) {
    const key = operationKey(action).join(":");
    if (!wait) {
        const { rows } = await client.query<{ acquired: boolean }>(
            "select pg_try_advisory_xact_lock(hashtextextended($1,0)) as acquired",
            [key],
        );
        return rows[0].acquired;
    }
    await client.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
        key,
    ]);
    return true;
}

export async function applyOnce(
    client: PoolClient,
    action: Action,
    input: unknown,
    authorize: (resource: string) => Promise<void>,
    apply: (digest: string) => Promise<{
        id: string;
        revision: number;
        details?: Record<string, unknown>;
    }>,
): Promise<Receipt> {
    const { operationId } = action;
    await lockOperation(client, action);
    const digest = fingerprint(input);
    const prior = await replay(client, action, authorize, digest);
    if (prior) return prior;
    const { id, revision, details } = await apply(digest);
    const result = receipt.parse({ id, revision, operationId });
    await client.query(
        "insert into receipts(workspace_id,actor_id,command,operation_id,digest,resource_id,result) values($1,$2,$3,$4,$5,$6,$7)",
        [...operationKey(action), digest, id, result],
    );
    await audit(client, {
        ...action,
        resourceId: id,
        details: { ...details, revision },
    });
    return result;
}

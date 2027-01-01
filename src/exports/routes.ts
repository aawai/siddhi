import { Hono } from "hono";
import type { PoolClient } from "pg";
import { exportQuery } from "../../shared/exports.ts";
import {
    authorized,
    pathId,
    requireSession,
    sessionEpoch,
    sessionHash,
} from "../api.ts";
import type { Environment } from "../app.ts";
import { retainObjects } from "../attachments/files.ts";
import {
    currentActor,
    projectAccess,
    workspaceAccess,
    type Principal,
} from "../identity/access.ts";
import { notFound, Rejection } from "../write.ts";
import { snapshot } from "./snapshot.ts";

export const exportRoutes = new Hono<Environment>();
exportRoutes.get("/workspaces/:id/export", async (c) => {
    const workspaceId = pathId(c);
    const query = exportQuery.safeParse(c.req.query());
    if (
        !query.success ||
        Object.values(c.req.queries()).some((values) => values?.length !== 1)
    )
        throw new Rejection(400, "INVALID_INPUT", "请从当前工作区重新发起导出");
    const { projectId, userId, epoch, check } = query.data;
    async function access(client: PoolClient, actor: Principal) {
        // Browser downloads cannot attach custom headers. Bind the URL to the
        // same expected principal and epoch, never to a bearer credential.
        if (actor.id !== userId)
            throw new Rejection(
                401,
                "ACCOUNT_CHANGED",
                "登录账号已改变，请重新确认",
            );
        if (sessionEpoch(c) !== epoch)
            throw new Rejection(
                401,
                "EPOCH_CHANGED",
                "服务已切换或恢复，请重新确认",
            );
        if (projectId) {
            if (
                (await projectAccess(client, projectId, actor.id))
                    .workspaceId !== workspaceId
            )
                notFound();
        } else await workspaceAccess(client, workspaceId, actor.id);
    }
    if (check || c.req.method === "HEAD") {
        await authorized(c, access);
        return c.json({ ok: true });
    }
    const db = c.get("db");
    // Keep the read snapshot and GC guard until the last byte is consumed or
    // the browser disconnects. Prime before sending any success headers.
    async function* download() {
        const client = await db.pool.connect();
        try {
            await client.query(
                "begin isolation level repeatable read read only",
            );
            await retainObjects(client);
            const actor = requireSession(
                c,
                await currentActor(client, sessionHash(c)),
            );
            await access(client, actor);
            const { rows } = await client.query<{ now: string }>(
                "select to_json(transaction_timestamp()) as now",
            );
            yield* snapshot(client, db.root, actor.id, {
                format: "siddhi/1",
                workspaceId,
                projectId: projectId ?? null,
                createdAt: rows[0].now,
                files: [],
            });
        } finally {
            try {
                await client.query("rollback");
            } finally {
                client.release();
            }
        }
    }
    const iterator = download();
    const first = await iterator.next();
    if (first.done) throw new Error("EMPTY_EXPORT");
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(first.value);
        },
        async pull(controller) {
            const next = await iterator.next();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
        },
        async cancel() {
            await iterator.return(undefined);
        },
    });
    return c.body(body, 200, {
        "Content-Type": "application/x-tar",
        "Content-Disposition": `attachment; filename="siddhi-${projectId ?? workspaceId}.tar"`,
        "Cross-Origin-Resource-Policy": "same-origin",
    });
});

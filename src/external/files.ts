import { Hono } from "hono";
import type { PoolClient } from "pg";
import {
    lease as leaseSchema,
    type Lease,
    type RunView,
} from "../../shared/execution.ts";
import { runFileStart } from "../../shared/run-files.ts";
import { studioCapability } from "../../shared/studio.ts";
import { authorizeStudioFile } from "../studio/output.ts";
import { input, pathId, type RequestContext } from "../api.ts";
import type { Environment } from "../app.ts";
import { lockQuota } from "../attachments/quota.ts";
import {
    cancel,
    complete,
    metadata,
    receive,
    reserveUpload,
    type UploadTransaction,
} from "../attachments/store.ts";
import {
    cleanupUpload,
    readChunk,
    streamAttachment,
} from "../attachments/transport.ts";
import { stale } from "../execution/policy.ts";
import {
    authorizeRun,
    nodeReceiptOnce,
    type ExecutionPrincipal,
} from "../execution/service.ts";
import { expired } from "../execution/store.ts";
import { audit, notFound, Rejection } from "../write.ts";
import { validated, withExecutor } from "./access.ts";

function readLease(c: RequestContext) {
    const invalid = new Rejection(400, "INVALID_INPUT", "请提供运行租约");
    let data: unknown;
    try {
        data = JSON.parse(c.req.header("X-Siddhi-Lease") ?? "");
    } catch (error) {
        if (error instanceof SyntaxError) throw invalid;
        throw error;
    }
    const parsed = leaseSchema.safeParse(data);
    if (!parsed.success) throw invalid;
    if (parsed.data.runId !== pathId(c)) notFound();
    return parsed.data;
}

async function access(
    client: PoolClient,
    principal: ExecutionPrincipal,
    lease: Lease,
    readId?: string,
) {
    const { run, plan, capability } = await authorizeRun(
        client,
        principal,
        lease,
    );
    if (run.state !== "claimed" && run.state !== "running") stale();
    if (!capability.permissions.includes("files")) notFound();
    // authorizeRun checked the frozen digest and current rights of both actors.
    if (
        readId &&
        plan.materials.some(
            (ref) => ref.type === "attachment" && ref.id === readId,
        )
    )
        return { run, plan, actor: principal.actorId };
    if (!capability.outputs.includes("attachment")) notFound();
    return {
        run,
        plan,
        actor: {
            actorId: principal.actorId,
            runId: run.id,
            itemId: lease.itemId,
        },
    };
}

export const fileRoutes = new Hono<Environment>();
const base = "/runs/:id/files";
const file = base + "/:fileId";
fileRoutes.post(base, async (c) => {
    const { lease, data } = await validated(c, async () => ({
        lease: readLease(c),
        data: await input(c, runFileStart),
    }));
    const { runId, itemId } = lease;
    const { operationId } = data;
    const request = { operationId, lease, file: data };
    return c.json(
        await withExecutor(c, async (client, principal) => {
            const { workspaceId, actorId, nodeId } = principal;
            // Browser reservations also lock quota before the item. Take it even
            // on replay: nodeReceiptOnce can acquire the item lock on either path.
            await lockQuota(client, workspaceId);
            let authorizedRun: RunView | undefined;
            const receipt = await nodeReceiptOnce(
                client,
                principal,
                runId,
                request,
                async () => {
                    const { run, plan } = await access(
                        client,
                        principal,
                        lease,
                    );
                    authorizedRun = run;
                    if (plan.capability.key === studioCapability.key)
                        await authorizeStudioFile(client, runId, plan, data);
                    const reserved = await reserveUpload(
                        client,
                        actorId,
                        workspaceId,
                        { ...data, itemId },
                    );
                    await client.query(
                        "insert into execution_outputs(run_id,attachment_id) values($1,$2)",
                        [runId, reserved.id],
                    );
                    await audit(client, {
                        workspaceId,
                        actorId,
                        operationId,
                        command: "execution.file.start",
                        resourceId: reserved.id,
                        details: { runId, nodeId, bytes: data.bytes },
                    });
                    return { ...reserved, operationId };
                },
            );
            // A historical receipt is not authorization to resume an upload.
            const run =
                authorizedRun ?? (await access(client, principal, lease)).run;
            const result = await metadata(
                client,
                { actorId, runId, itemId },
                receipt.id,
            );
            if (await expired(client, run)) stale();
            return result;
        }),
    );
});

function readFile(c: RequestContext) {
    return withExecutor(c, async (client, principal) => {
        const lease = readLease(c);
        const id = pathId(c, "fileId");
        const { actor } = await access(client, principal, lease, id);
        return metadata(client, actor, id);
    });
}
fileRoutes.get(file, async (c) => c.json(await readFile(c)));
fileRoutes.get(file + "/content", async (c) =>
    streamAttachment(c, await readFile(c)),
);

async function writeFile(
    c: RequestContext,
    action: "chunk" | "complete" | "cancel",
) {
    const { lease, id, chunk } = await validated(c, async () => ({
        lease: readLease(c),
        id: pathId(c, "fileId"),
        chunk: action === "chunk" ? await readChunk(c) : undefined,
    }));
    const db = c.get("db");
    const authorize: UploadTransaction = (work) =>
        withExecutor(c, async (client, principal) => {
            const { actor, run } = await access(client, principal, lease);
            const result = await work(client, actor);
            if (await expired(client, run)) stale();
            return result;
        });
    const result =
        action === "complete"
            ? await complete(db, id, authorize)
            : await authorize(async (client, actor) => {
                  if (chunk)
                      return receive(
                          db,
                          client,
                          actor,
                          id,
                          chunk.offset,
                          chunk.bytes,
                      );
                  await cancel(client, actor, id);
                  return { ok: true };
              });
    if (!chunk) await cleanupUpload(c, id);
    return c.json(result);
}
fileRoutes.put(file, (c) => writeFile(c, "chunk"));
fileRoutes.post(file + "/complete", (c) => writeFile(c, "complete"));
fileRoutes.delete(file, (c) => writeFile(c, "cancel"));

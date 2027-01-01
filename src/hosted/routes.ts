import { Hono } from "hono";
import { approvalRequest } from "../../shared/approvals.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { PoolClient } from "pg";
import {
    hostedPlan,
    canHostPatch,
    type HostedOptions,
    type HostedPlan,
} from "../../shared/hosted.ts";
import { authorized, input, pathId, type RequestContext } from "../api.ts";
import type { Environment } from "../app.ts";
import { capabilityFor } from "../execution/identity.ts";
import { stale } from "../execution/policy.ts";
import { claimAction, listActions } from "../execution/service.ts";
import { resolveGitInput } from "../git/service.ts";
import { getItem } from "../items/store.ts";
import { openChannel } from "../models/channel.ts";
import { modelGate } from "../models/gate.ts";
import { enqueueHosted } from "../models/host.ts";
import { readDirectory } from "../models/settings.ts";
import { preflightSandbox } from "../sandbox/runtime.ts";
import {
    fingerprint,
    forbidden,
    invalid,
    notFound,
    replay,
    Rejection,
} from "../write.ts";
import { agentOptions, safePath } from "./protocol.ts";
import { publishableRef, writable } from "./publish.ts";
import { launchHosted } from "./run.ts";

const endpoint = "/items/:id/execution/hosted";
export const hostedRoutes = new Hono<Environment>();

function binary(executor: HostedPlan["executor"]) {
    const path =
        executor === "omp"
            ? process.env.SIDDHI_OMP_BINARY
            : process.env.SIDDHI_CODEX_BINARY;
    return process.platform === "linux" && path && isAbsolute(path)
        ? path
        : undefined;
}

async function scope(
    c: RequestContext,
    client: PoolClient,
    actorId: string,
    lock = false,
) {
    const item = await getItem(client, actorId, pathId(c), lock);
    if (item.ownerId !== actorId) forbidden();
    return item;
}
async function options(
    c: RequestContext,
    client: PoolClient,
    item: { id: string; workspaceId: string },
): Promise<HostedOptions> {
    const { enabled, generation, models, providers } = await readDirectory(
        client,
        c.get("db"),
        item.workspaceId,
    );
    const { rows } = await client.query<{
        id: string;
        repository: string;
        ref: string;
    }>("select id,repository,ref from git_checkouts where item_id=$1", [
        item.id,
    ]);
    return {
        enabled,
        generation,
        executors: (["omp", "codex"] as const).filter((e) => binary(e)),
        writable: rows
            .filter((r) => writable(r.repository) && publishableRef(r.ref))
            .map((r) => r.id),
        models: models.flatMap((m) => {
            const provider = providers.find((p) => p.id === m.providerId);
            const { text, tools, contextTokens, contextSource } = m.info;
            if (
                !m.enabled ||
                !provider?.enabled ||
                provider.protocol !== "openai" ||
                !["anonymous", "configured"].includes(provider.credential) ||
                m.inputMicrosPerMillion !== 0 ||
                m.outputMicrosPerMillion !== 0 ||
                !text.supported ||
                !tools.supported ||
                !contextTokens ||
                [text.source, tools.source, contextSource].includes(
                    "unknown",
                ) ||
                !/^[a-zA-Z0-9_][a-zA-Z0-9_./:@+-]*$/.test(m.name)
            )
                return [];
            return [
                {
                    reference: {
                        providerId: provider.id,
                        providerRevision: provider.revision,
                        modelId: m.id,
                        modelRevision: m.revision,
                    },
                    displayName: m.displayName,
                    name: m.name,
                    provider: provider.name,
                    origin: new URL(provider.baseUrl).origin,
                    contextTokens,
                    isDefault: m.isDefault,
                },
            ];
        }),
    };
}
hostedRoutes.get(endpoint, async (c) =>
    c.json(
        await authorized(c, async (client, actor) =>
            options(c, client, await scope(c, client, actor.id)),
        ),
    ),
);

async function validate(
    c: RequestContext,
    client: PoolClient,
    actorId: string,
    plan: HostedPlan,
) {
    const item = await scope(c, client, actorId, true);
    const { definition } = await capabilityFor(
        client,
        item.workspaceId,
        plan.capability,
    );
    if (!canHostPatch(definition)) invalid("请选择支持托管补丁交付的能力");
    const choices = await options(c, client, item);
    const model = choices.models.find(
        (entry) => fingerprint(entry.reference) === fingerprint(plan.model),
    );
    if (
        !choices.enabled ||
        choices.generation !== plan.hosted.generation ||
        !model ||
        plan.hosted.maxOutputTokens > model.contextTokens
    )
        stale();
    const checkout = await resolveGitInput(
        client,
        actorId,
        item.id,
        plan.materials[0].id,
        true,
    );
    if (
        checkout.digest !== plan.materials[0].digest ||
        (plan.hosted.delivery === "pull_request" &&
            !choices.writable.includes(checkout.id))
    )
        stale();
    if (
        plan.hosted.delivery === "pull_request" &&
        !approvalRequest.shape.parameters.options[1].shape.title.safeParse(
            plan.title,
        ).success
    )
        invalid("拉取请求标题不能包含控制字符或超过 250 字");
    const { readOnly } = plan.hosted;
    const blocked = [
        ...plan.paths.allow,
        ...plan.paths.deny,
        ...checkout.paths.deny,
    ];
    if (
        new Set(readOnly).size !== readOnly.length ||
        plan.paths.allow.some((path) => !safePath(path)) ||
        readOnly.some(
            (path) =>
                !safePath(path) ||
                path.endsWith("/") ||
                blocked.some(
                    (r) =>
                        r === path || (r.endsWith("/") && path.startsWith(r)),
                ),
        )
    )
        invalid("请逐个指定独立的只读文件，不允许工程启动配置或受限路径");
    return { item, model };
}

hostedRoutes.post(endpoint, async (c) => {
    const plan = await input(c, hostedPlan);
    // A lost response must be recoverable even when the binary, model or
    // sandbox is no longer available. The receipt grants no execution rights.
    const prior = await authorized(c, async (client, actor) => {
        const item = await scope(c, client, actor.id, true);
        const key = {
            workspaceId: item.workspaceId,
            actorId: actor.id,
            operationId: plan.operationId,
        };
        const node = await replay(
            client,
            { ...key, command: "ai.host" },
            async (id) => {
                const row = await client.query(
                    "select from execution_hosts h join execution_nodes n on n.id=h.node_id where h.node_id=$1 and n.workspace_id=$2 and n.actor_id=$3",
                    [id, item.workspaceId, actor.id],
                );
                if (!row.rowCount) notFound();
            },
            fingerprint({ itemId: item.id, plan }),
        );
        if (!node) return null;
        return (
            (await replay(
                client,
                { ...key, command: "execution.plan" },
                async (id) => {
                    const row = await client.query(
                        "select from execution_actions where id=$1 and item_id=$2 and actor_id=$3",
                        [id, item.id, actor.id],
                    );
                    if (!row.rowCount) notFound();
                },
                fingerprint({
                    itemId: item.id,
                    plan: { ...plan, nodeId: node.id },
                }),
            )) ?? notFound()
        );
    });
    if (prior) return c.json(prior);
    const executable = binary(plan.executor);
    if (!executable) invalid("宿主未配置此隔离执行器");
    const db = c.get("db");
    const shutdown = c.get("shuttingDown");
    const { item, model } = await authorized(c, (client, actor) =>
        validate(c, client, actor.id, plan),
    );
    const channel = await openChannel(db, item.workspaceId, shutdown);
    let started = false;
    try {
        const workspace = await mkdtemp(join(tmpdir(), "siddhi-preflight-"));
        try {
            await preflightSandbox({
                ...agentOptions(executable, plan, model),
                workspace,
                gatewaySocket: channel.gatewaySocket,
                signal: shutdown,
                deadline: new Date(Date.now() + 15000),
                onLine() {
                    throw new Error("Unexpected preflight output");
                },
            });
        } catch {
            throw new Rejection(
                503,
                "SANDBOX_UNAVAILABLE",
                "执行隔离预检未通过，未派发任务",
            );
        } finally {
            await rm(workspace, { recursive: true, force: true });
        }
        const { action, job } = await modelGate(
            db.pool,
            item.workspaceId,
        ).decide(() =>
            authorized(c, async (client, actor) => {
                shutdown.throwIfAborted();
                await validate(c, client, actor.id, plan);
                const { action, principal, replayed } = await enqueueHosted(
                    client,
                    actor.id,
                    item.id,
                    plan,
                );
                if (replayed) return { action };
                const candidate = (await listActions(client, principal)).find(
                    (v) => v.actionId === action.id,
                );
                if (!candidate) invalid("当前任务无法领取，未创建托管行动");
                const { actionId, runId, generation, authGeneration } =
                    candidate;
                const { lease } = await claimAction(client, principal, {
                    operationId: crypto.randomUUID(),
                    actionId,
                    runId,
                    generation,
                    authGeneration,
                });
                return { action, job: { principal, lease } };
            }),
        );
        if (job) {
            launchHosted({
                pool: db.pool,
                shutdown,
                ...job,
                plan,
                executable,
                model,
                channel,
            });
            started = true;
        }
        return c.json(action);
    } finally {
        if (!started) await channel.close();
    }
});

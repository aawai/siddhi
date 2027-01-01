import type { PoolClient } from "pg";
import type { CatalogEntry, CatalogRequest } from "../../shared/providers.ts";
import { authorized, type RequestContext } from "../api.ts";
import { manage } from "../execution/identity.ts";
import {
    applyOnce,
    fingerprint,
    notFound,
    Rejection,
    replay,
} from "../write.ts";
import {
    lockHosted,
    origins,
    recordExit,
    recordRefusal,
    requireGeneration,
    witnessDispatch,
    withdraw,
} from "./control.ts";
import { modelGate } from "./gate.ts";
import { parseCatalog, requireProvider, saveCatalog } from "./settings.ts";
import { authorizeOrigin, openModel, resolveEndpoint } from "./transport.ts";

function invalidCatalog(): never {
    throw new Rejection(422, "CATALOG_INVALID", "服务商返回的清单格式无效");
}
async function parse(body: Response, key: string | null) {
    let value: unknown;
    try {
        value = await body.json();
    } catch (e) {
        if (e instanceof SyntaxError) invalidCatalog();
        throw e;
    }
    const entries = parseCatalog(value);
    if (key && entries.some((entry) => entry.name.includes(key)))
        invalidCatalog();
    return entries;
}
export async function catalog(
    c: RequestContext,
    actorId: string,
    workspaceId: string,
    request: CatalogRequest,
) {
    const { providerId, providerRevision, purpose, generation, operationId } =
        request;
    const action = {
        actorId,
        workspaceId,
        command: "ai." + purpose,
        operationId,
    };
    const db = c.get("db");
    const gate = modelGate(db.pool, workspaceId);
    const admin = <T>(run: (client: PoolClient) => Promise<T>) =>
        authorized(c, async (client, actor) => {
            if (actorId !== actor.id) notFound();
            await manage(client, actorId, workspaceId);
            return run(client);
        });
    const existing = (client: PoolClient) =>
        replay(
            client,
            action,
            async (id) => {
                if (id !== providerId) notFound();
            },
            fingerprint(request),
        );
    const flight = gate.track(
        providerId,
        purpose,
        AbortSignal.any([c.get("shuttingDown"), c.req.raw.signal]),
    );
    const { signal } = flight;
    let permitted = false;
    let dispatched = false;
    const current = async (client: PoolClient) => {
        signal.throwIfAborted();
        await requireGeneration(client, workspaceId, generation);
        const row = (
            await client.query<{ id: string }>(
                `select operation_id as id from model_exits e where workspace_id=$1 and provider_id=$2 and event='dispatched' and purpose=$3 order by e.id desc limit 1`,
                [workspaceId, providerId, purpose],
            )
        ).rows[0];
        if (row?.id !== operationId)
            throw new Rejection(
                409,
                "CATALOG_STALE",
                "清单请求已由更新的操作替代",
            );
    };
    try {
        const first = await admin(async (client) => {
            const prior = await existing(client);
            if (prior) return { prior };
            await requireGeneration(client, workspaceId, generation);
            const provider = (
                await requireProvider(
                    client,
                    db,
                    workspaceId,
                    providerId,
                    providerRevision,
                )
            ).provider;
            return { base: provider.baseUrl };
        });
        if (first.prior) return first.prior;
        const target = await resolveEndpoint(first.base, signal);
        const result = await gate.decide(async () => {
            const context = await admin(async (client) => {
                const prior = await existing(client);
                if (prior) return { prior };
                await requireGeneration(client, workspaceId, generation);
                const { provider, apiKey } = await requireProvider(
                    client,
                    db,
                    workspaceId,
                    providerId,
                    providerRevision,
                );
                if (provider.baseUrl !== first.base) notFound();
                const trusted = authorizeOrigin(
                    target,
                    purpose,
                    await origins(client, workspaceId),
                );
                signal.throwIfAborted();
                await recordExit(client, workspaceId, {
                    event: "permitted",
                    code: null,
                    providerId,
                    purpose,
                    generation,
                    operationId,
                });
                return { trusted, protocol: provider.protocol, apiKey };
            });
            if (context.prior) return { prior: context.prior };
            permitted = true;
            const { trusted, protocol, apiKey } = context;
            signal.throwIfAborted();
            flight.bind(trusted);
            const response = openModel(trusted, {
                operationId,
                protocol,
                apiKey,
                path: "models",
                signal,
            });
            dispatched = true;
            return {
                response: await witnessDispatch(
                    db,
                    workspaceId,
                    request,
                    response,
                    flight.cancel,
                ),
                apiKey,
            };
        });
        if (result.prior) return result.prior;
        const response = await result.response();
        let entries: CatalogEntry[] | null = null;
        if (purpose === "catalog")
            entries = await parse(response, result.apiKey);
        else await response.arrayBuffer();
        return await gate.decide(async () => {
            return admin(async (client) => {
                await current(client);
                await lockHosted(client, workspaceId);
                signal.throwIfAborted();
                const receipt = await applyOnce(
                    client,
                    action,
                    request,
                    () => manage(client, actorId, workspaceId),
                    async () => {
                        signal.throwIfAborted();
                        await saveCatalog(
                            client,
                            workspaceId,
                            request,
                            entries,
                            null,
                        );
                        return {
                            id: providerId,
                            revision: providerRevision,
                            details: { purpose, count: entries?.length },
                        };
                    },
                );
                await withdraw(client, workspaceId, "settings");
                signal.throwIfAborted();
                return receipt;
            });
        });
    } catch (error) {
        const failure =
            error instanceof Rejection
                ? error
                : new Rejection(
                      503,
                      signal.aborted ? "MODEL_CANCELLED" : "MODEL_FAILED",
                      signal.aborted ? "模型请求已中止" : "无法读取模型服务",
                  );
        if (!dispatched)
            await recordRefusal(
                db,
                workspaceId,
                request,
                failure.code,
                permitted,
            );
        else if (
            !signal.aborted &&
            /^(MODEL_|CATALOG_INVALID)/.test(failure.code)
        ) {
            await gate.decide(async () => {
                if (signal.aborted) return;
                await admin(async (client) => {
                    await current(client);
                    signal.throwIfAborted();
                    await saveCatalog(
                        client,
                        workspaceId,
                        request,
                        null,
                        failure.code,
                    );
                    signal.throwIfAborted();
                });
            });
        }
        throw failure;
    } finally {
        flight.done();
    }
}

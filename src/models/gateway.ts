import type { OrderIntent } from "../../shared/metering.ts";
import type { DatabaseTarget } from "../database/target.ts";
import { activeLease } from "../execution/live.ts";
import {
    reserveOrder,
    beginOrder,
    finishOrder,
    interruptOrder,
} from "../metering/orders.ts";
import { Rejection, sha256, transaction } from "../write.ts";
import {
    origins,
    recordExit,
    recordRefusal,
    requireGeneration,
    witnessDispatch,
} from "./control.ts";
import { modelGate } from "./gate.ts";
import type { Permission } from "./host.ts";
import { prepareGeneration, forwardGeneration } from "./protocol.ts";
import { requireModel, requireProvider } from "./settings.ts";
import { resolveEndpoint, authorizeOrigin, openModel } from "./transport.ts";

type Generation = {
    path: string;
    body: unknown;
    operationId: string;
    signal: AbortSignal;
    write: (chunk: Uint8Array, stream: boolean) => Promise<void>;
};

type Dispatch = Pick<
    Awaited<ReturnType<typeof beginOrder>>,
    "id" | "revision" | "workspaceId"
>;

// Only the private per-run channel supplies the permission. Every request,
// including a second call on the same socket, must earn its own dispatch.
export async function generate(
    db: DatabaseTarget,
    permission: Permission,
    request: Generation,
) {
    const { workspaceId, generation, approvalId } = permission;
    const { model, expiresAt, maxOutputTokens, maxMicros, ...lease } =
        permission.grant;
    const { providerId, providerRevision } = model;
    const { operationId, path, body } = request;
    const exit = {
        operationId,
        providerId,
        generation,
        purpose: "generation" as const,
    };
    const gate = modelGate(db.pool, workspaceId);
    const flight = gate.track(
        providerId,
        exit.purpose,
        request.signal,
        lease.runId,
    );
    const { signal } = flight;
    let held: Dispatch | undefined;
    let permitted = false;
    let submitted = false;
    const validUntil = Date.parse(expiresAt);
    function check(leaseExpires = validUntil) {
        signal.throwIfAborted();
        if (Date.now() >= Math.min(validUntil, leaseExpires))
            throw new Rejection(409, "MODEL_EXPIRED", "本次授权已到期");
    }
    try {
        const { prepared, intent, selected, base, order } = await transaction(
            db.pool,
            async (c) => {
                check();
                await requireGeneration(c, workspaceId, generation);
                await activeLease(c, lease);
                const selected = await requireModel(c, workspaceId, model);
                const { provider } = await requireProvider(
                    c,
                    db,
                    workspaceId,
                    providerId,
                    providerRevision,
                );
                const prepared = prepareGeneration(
                    provider.protocol,
                    path,
                    body,
                    selected,
                    maxOutputTokens,
                );
                if (prepared.estimateMicros > maxMicros)
                    throw new Rejection(
                        422,
                        "MODEL_BUDGET",
                        "本次预计费用超过审批上限",
                    );
                const intent: OrderIntent = {
                    ...lease,
                    operationId,
                    model,
                    providerId,
                    kind: "model",
                    approvalId,
                    estimateMicros: prepared.estimateMicros,
                    requestDigest: sha256(prepared.path + "\n" + prepared.body),
                };
                const order = await reserveOrder(c, db, intent);
                if (!order.created)
                    throw new Rejection(
                        409,
                        "MODEL_REPLAY",
                        "此请求已登记，请核对原单",
                    );
                return {
                    prepared,
                    intent,
                    selected,
                    base: provider.baseUrl,
                    order,
                };
            },
        );
        held = order;
        const target = await resolveEndpoint(base, signal);
        const { response, apiKey } = await gate.decide(async () => {
            const sent = await transaction(db.pool, async (c) => {
                check();
                await requireGeneration(c, workspaceId, generation);
                // Re-check the material versions and the frozen provider/model
                // under item locks even if DNS or the shutdown gate took time.
                const { run } = await activeLease(c, lease);
                const leaseExpires = Date.parse(run.expiresAt!);
                const { provider, apiKey } = await requireProvider(
                    c,
                    db,
                    workspaceId,
                    providerId,
                    providerRevision,
                );
                const trusted = authorizeOrigin(
                    target,
                    exit.purpose,
                    await origins(c, workspaceId),
                );
                check();
                await recordExit(c, workspaceId, {
                    ...exit,
                    event: "permitted",
                    code: null,
                });
                return {
                    trusted,
                    protocol: provider.protocol,
                    apiKey,
                    leaseExpires,
                    order: await beginOrder(c, db, intent),
                };
            });
            permitted = true;
            held = sent.order;
            check(sent.leaseExpires);
            flight.bind(sent.trusted);
            // openModel starts the request synchronously; don't hold the
            // shutdown barrier for headers, the response or the client's reads.
            const response = openModel(sent.trusted, {
                operationId,
                protocol: sent.protocol,
                apiKey: sent.apiKey,
                path: prepared.path,
                body: prepared.body,
                signal,
            });
            submitted = true;
            return {
                response: await witnessDispatch(
                    db,
                    workspaceId,
                    exit,
                    response,
                    flight.cancel,
                ),
                apiKey: sent.apiKey,
            };
        });
        const {
            receipt: { actualMicros, ...usage },
            terminal,
        } = await forwardGeneration(
            await response(),
            prepared,
            selected,
            apiKey,
            (chunk) => request.write(chunk, prepared.stream),
            signal,
        );
        await transaction(db.pool, (c) =>
            finishOrder(c, db, order.id, {
                state: "settled",
                actualMicros,
                usage,
                proof: "已核对同次模型响应中的用量与冻结单价",
            }),
        );
        held = undefined;
        signal.throwIfAborted();
        await request.write(terminal, prepared.stream);
    } catch (error) {
        const failure =
            error instanceof Rejection
                ? error
                : new Rejection(
                      503,
                      signal.aborted ? "MODEL_CANCELLED" : "MODEL_FAILED",
                      "生成已中断，请核对原单",
                  );
        const own = held;
        if (own)
            await transaction(db.pool, (c) =>
                interruptOrder(c, db, own, submitted),
            );
        if (!submitted)
            await recordRefusal(db, workspaceId, exit, failure.code, permitted);
        throw failure;
    } finally {
        flight.done();
    }
}

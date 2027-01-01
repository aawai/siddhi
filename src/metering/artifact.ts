import type { OrderIntent } from "../../shared/metering.ts";
import type { DatabaseTarget } from "../database/target.ts";
import { invalid, Rejection, transaction } from "../write.ts";
import {
    beginOrder,
    finishOrder,
    reserveOrder,
    interruptOrder,
} from "./orders.ts";

type Bill = { actualMicros: number; proof: string };
// Only the registered, trusted adapter chooses the target, price and payload.
// A lookup or file read must not initiate work. An unknown lookup is not a
// negative receipt, even if the upstream no longer lists the operation.
export interface ArtifactAdapter<T> {
    submit(operationId: string, signal: AbortSignal): Promise<Bill>;
    lookup(operationId: string, signal: AbortSignal): Promise<Bill | null>;
    download(operationId: string, signal: AbortSignal): Promise<T>;
}
export async function meteredArtifact<T>(
    db: DatabaseTarget,
    intent: OrderIntent,
    adapter: ArtifactAdapter<T>,
    signal: AbortSignal,
): Promise<T> {
    if (intent.kind !== "tool") invalid("工具产物不能通过模型订单取得");
    signal.throwIfAborted();
    const state = () =>
        transaction(db.pool, (client) => reserveOrder(client, db, intent));
    const order = await state();
    const { operationId, id } = order;
    const settle = (bill: Bill) =>
        transaction(db.pool, (client) =>
            finishOrder(client, db, id, {
                state: "settled",
                actualMicros: bill.actualMicros,
                proof: bill.proof,
            }),
        );
    // A replay never owns the reservation, including when aborted in the queue.
    if (!order.created) signal.throwIfAborted();
    if (order.state === "reserved" && order.created) {
        let own: Pick<typeof order, "id" | "workspaceId" | "revision"> = order;
        let submitted = false;
        try {
            signal.throwIfAborted();
            own = await transaction(db.pool, (c) => beginOrder(c, db, intent));
            signal.throwIfAborted();
            submitted = true;
            await settle(await adapter.submit(operationId, signal));
        } catch (error) {
            await transaction(db.pool, (c) =>
                interruptOrder(c, db, own, submitted),
            );
            throw error;
        }
    } else if (order.state === "unknown") {
        const bill = await adapter.lookup(operationId, signal);
        if (bill) await settle(bill);
    }
    if (order.state !== "settled" && (await state()).state !== "settled")
        throw new Rejection(
            409,
            "ORDER_UNRESOLVED",
            "原单未结算，不能重复生成或下载",
        );
    // The charge is already final. File transport errors cannot change it.
    signal.throwIfAborted();
    return adapter.download(operationId, signal);
}

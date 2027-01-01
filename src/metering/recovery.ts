import { z } from "zod";
import type { PoolClient } from "pg";
import { id } from "../../shared/identity.ts";
import { digest, revision } from "../../shared/documents.ts";
import { resolution } from "../../shared/metering.ts";
import { failure } from "../database/storage.ts";
import type { DatabaseTarget } from "../database/target.ts";
import { transaction } from "../write.ts";
import { finishOrder } from "./orders.ts";
import { compareJournal, type RecoveryOutcome } from "./restore.ts";

const acknowledgement = z.strictObject({
    installationId: id,
    generation: revision,
    sequence: z.int().nonnegative(),
    checkedActions: z.array(id).default([]),
    checksum: digest,
    proof: z.string().trim().min(1).max(2000),
});
const disposition = resolution.extend({
    installationId: id,
    generation: revision,
});
export async function executionReview(client: PoolClient, generation: number) {
    // A pre-metering installation in safe mode cannot migrate until the
    // administrator has reviewed and resumed its original manual access.
    if (
        !(
            await client.query(
                "select where to_regclass('public.execution_recovery') is not null",
            )
        ).rowCount
    )
        return null;
    return (
        (
            await client.query<{
                verified: boolean;
                outcome: RecoveryOutcome;
                reviewedAt: string | null;
            }>(
                `select verified,outcome,to_json(reviewed_at) as "reviewedAt" from execution_recovery where epoch=$1`,
                [generation],
            )
        ).rows[0] ?? null
    );
}
async function review(client: PoolClient, db: DatabaseTarget) {
    const recovery = await executionReview(client, db.generation);
    const evidence = await compareJournal(client, db);
    const { rows } = await client.query<{
        id: string;
        operationId: string;
        revision: number;
        state: string;
        reservedMicros: number;
    }>(
        `select id,operation_id as "operationId",revision,state,reserved_micros::float8 as "reservedMicros" from execution_orders where actual_micros is null order by id`,
    );
    return {
        installationId: db.id,
        generation: db.generation,
        verified: !!evidence && (db.generation === 1 || !!recovery?.verified),
        sequence: evidence?.sequence ?? null,
        checksum: evidence?.checksum ?? null,
        unknown: rows,
        recovery,
    };
}
// These commands are local to the exclusive admin installation. They never
// schedule work or restore old limits, node grants or integration credentials.
export function chargeReview(db: DatabaseTarget) {
    return transaction(db.pool, (c) => review(c, db), true);
}
export async function confirmCharges(db: DatabaseTarget, selection: unknown) {
    const input = acknowledgement.safeParse(selection);
    if (!input.success) throw failure("INVALID_CHARGE_CONFIRMATION");
    const { data } = input;
    return transaction(db.pool, async (client) => {
        const current = await review(client, db);
        if (
            !current.verified ||
            !current.recovery ||
            current.unknown.length ||
            current.checksum !== data.checksum ||
            current.sequence !== data.sequence ||
            data.installationId !== db.id ||
            data.generation !== db.generation
        )
            throw failure("INVALID_CHARGE_CONFIRMATION");
        const held = current.recovery.outcome.heldActions ?? [];
        if (
            held.length !== data.checkedActions.length ||
            [...data.checkedActions].sort().some((id, i) => id !== held[i])
        )
            throw failure("INVALID_ACTION_CONFIRMATION");
        if (held.length) {
            // A backup can predate an action entirely. Check its ID above,
            // without recreating a row or treating another state as a hold.
            if (
                (
                    await client.query(
                        "select from execution_actions where id=any($1::uuid[]) and state<>'review' limit 1",
                        [held],
                    )
                ).rowCount
            )
                throw failure("INVALID_ACTION_CONFIRMATION");
            await client.query(
                "update execution_actions set state='stopped',revision=revision+1 where id=any($1::uuid[]) and state='review'",
                [held],
            );
        }
        const result = await client.query(
            `update execution_recovery set reviewed_at=clock_timestamp(),review=$3
            where epoch=$1 and verified and reviewed_at is null and exists(select from installation where generation=$1 and id=$2 and not safe_mode)
            and not exists(select from metering_journal where blocked is not null)`,
            [db.generation, db.id, data.proof],
        );
        if (!result.rowCount) throw failure("CHARGES_STILL_FROZEN");
        await client.query(
            "insert into audit(command,resource_id,details) values('recovery.charges',$1,$2)",
            [
                db.id,
                {
                    generation: db.generation,
                    sequence: data.sequence,
                    checksum: data.checksum,
                    checkedActions: held,
                    hostUid: process.getuid?.(),
                },
            ],
        );
        return { generation: db.generation, reviewed: true };
    });
}
export async function settleRecovered(db: DatabaseTarget, selection: unknown) {
    const parsed = disposition.safeParse(selection);
    if (!parsed.success) throw failure("INVALID_ORDER_CONFIRMATION");
    const input = parsed.data;
    return transaction(db.pool, async (c) => {
        if (
            input.installationId !== db.id ||
            input.generation !== db.generation ||
            (input.resolution === "released" && input.actualMicros !== 0)
        )
            throw failure("INVALID_ORDER_CONFIRMATION");
        const current = await c.query(
            `select from execution_orders where id=$1 and operation_id=$2 and recovered and state='unknown'
            and exists(select from installation where generation=$3 and not safe_mode)`,
            [input.orderId, input.operationId, db.generation],
        );
        if (!current.rowCount || !(await compareJournal(c, db)))
            throw failure("INVALID_ORDER_CONFIRMATION");
        const next = await finishOrder(
            c,
            db,
            input.orderId,
            {
                state: input.resolution,
                actualMicros: input.actualMicros,
                proof: input.proof,
            },
            input.revision,
        );
        return { id: next.id, revision: next.revision, state: next.state };
    });
}

// Runs once before the service starts accepting requests, never on a live
// queue. A 'sent' intent is not proof that a provider did or did not charge.
export async function reconcileInterrupted(db: DatabaseTarget) {
    const current = await transaction(
        db.pool,
        async (c) => {
            const rows = await c.query(
                "select from metering_journal where blocked is not null",
            );
            if (rows.rowCount) return null;
            return review(c, db);
        },
        true,
    );
    if (!current) return;
    if (!current.verified) {
        await db.pool.query(
            `insert into metering_journal(blocked) values('JOURNAL_UNTRUSTED') on conflict(singleton) do update set blocked=excluded.blocked`,
        );
        return;
    }
    for (const order of current.unknown) {
        if (order.state === "unknown") continue;
        const result =
            order.state === "reserved"
                ? {
                      state: "released" as const,
                      proof: "重启前尚未发出，取消预留",
                  }
                : {
                      state: "unknown" as const,
                      proof: "重启前已提交出站意图，请核对原操作",
                  };
        await transaction(db.pool, (c) =>
            finishOrder(c, db, order.id, result, order.revision),
        );
    }
}

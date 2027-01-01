import { setTimeout as sleep } from "node:timers/promises";
import type { Pool } from "pg";
import { transaction } from "../write.ts";

const failures = new WeakMap<Pool, string>();
export function failedAt(pool: Pool) {
    return failures.get(pool) ?? null;
}

// The transaction lock has to precede selection, not just the UPDATE: a
// second writer must never commit a higher cursor while an earlier allocation
// is uncommitted. The outbox UUID is only a stable *batch* order, not a fence.
async function dispatch(pool: Pool) {
    return transaction(pool, async (client) => {
        await client.query("set local statement_timeout = '2s'");
        const lock = await client.query<{ acquired: boolean }>(
            "select pg_try_advisory_xact_lock(1936286820,2) as acquired",
        );
        if (!lock.rows[0].acquired) return false;
        const result = await client.query(`with batch as materialized (
            select o.id from outbox o join installation using (generation)
            where dispatched_at is null and not safe_mode order by o.id limit 256 for update of o
        ), delivered as (
            insert into inbox_events(outbox_id)
            select id from batch order by id on conflict(outbox_id) do nothing returning outbox_id
        ) update outbox o set dispatched_at=clock_timestamp()
          from batch b where o.id=b.id and (exists(select from delivered where outbox_id=b.id)
            or exists(select from inbox_events where outbox_id=b.id))`);
        failures.delete(pool);
        return result.rowCount === 256;
    });
}

export function startInbox(pool: Pool): () => Promise<void> {
    const stop = new AbortController();
    const { signal } = stop;
    async function consume() {
        while (!signal.aborted) {
            try {
                if (await dispatch(pool)) continue;
            } catch {
                // Log the incident once, never the query, exception or payload.
                if (!failures.has(pool)) {
                    failures.set(pool, new Date().toISOString());
                    console.error("INBOX_DELIVERY_FAILED");
                }
            }
            try {
                await sleep(failures.has(pool) ? 1000 : 200, undefined, {
                    signal,
                });
            } catch (error) {
                if (!signal.aborted) throw error;
            }
        }
    }
    const done = consume();
    return () => {
        stop.abort();
        return done;
    };
}

import { createBackup } from "../database/backup.ts";
import { errorCode } from "../database/storage.ts";
import type { DatabaseTarget } from "../database/target.ts";
import { transaction } from "../write.ts";
import { collectUnused } from "./collection.ts";

// A durable due time plus the transaction lock lets a second process take
// over a job interrupted before recording an outcome, without double firing.
export async function runScheduledBackup(db: DatabaseTarget) {
    return transaction(db.pool, async (client) => {
        const lock = await client.query(
            "select pg_try_advisory_xact_lock(21037,2) as acquired",
        );
        if (!lock.rows[0].acquired) return null;
        const { rows } = await client.query<{ due: string }>(
            `select next_at::text due from backup_schedule where next_at<=clock_timestamp()`,
        );
        if (!rows.length) return null;
        let point;
        let error: string | null = null;
        try {
            point = await createBackup(db, "scheduled");
        } catch (e) {
            error = errorCode(e);
            console.error(
                JSON.stringify({
                    event: "scheduled_backup_failed",
                    code: error,
                }),
            );
        }
        await client.query(
            `update backup_schedule set last_at=clock_timestamp(),last_error=$2,
            next_at=case when next_at=$1::timestamptz then clock_timestamp()+make_interval(mins=>interval_minutes) else next_at end`,
            [rows[0].due, error],
        );
        return { point, error };
    });
}
export function startBackups(db: DatabaseTarget) {
    let nextCollection = 0;
    let pending: Promise<void> | undefined;
    let initialized = false;
    async function check() {
        if (!initialized) {
            await db.pool.query(
                `insert into backup_schedule(interval_minutes,next_at) values(1440,now()+interval '1 day') on conflict do nothing`,
            );
            initialized = true;
        }
        await runScheduledBackup(db);
        if (Date.now() >= nextCollection) {
            const result = await collectUnused(db);
            if (!result.skipped) nextCollection = Date.now() + 3600000;
        }
    }
    function tick() {
        pending ??= check()
            .catch((e) =>
                console.error(
                    JSON.stringify({
                        event: "storage_maintenance_failed",
                        code: errorCode(e),
                    }),
                ),
            )
            .finally(() => {
                pending = undefined;
            });
    }
    const timer = setInterval(tick, 15000);
    timer.unref();
    tick();
    return async () => {
        clearInterval(timer);
        await pending;
    };
}

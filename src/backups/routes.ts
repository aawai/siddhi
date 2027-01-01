import { statfs } from "node:fs/promises";
import { Hono } from "hono";
import type { PoolClient } from "pg";
import { backupStatus, changeSchedule } from "../../shared/backups.ts";
import { authorized, input } from "../api.ts";
import type { Environment } from "../app.ts";
import { audit, forbidden, Rejection } from "../write.ts";

async function status(client: PoolClient, root: string) {
    const { rows } = await client.query(`with points as (
       select state,finished_at,json_build_object('id',id,'kind',trigger_kind,'finishedAt',finished_at,'error',error_code) as entry
       from backups where finished_at is not null
    ) select coalesce(s.interval_minutes,1440) as "intervalMinutes",to_json(s.next_at) as "nextAt",s.last_error as "lastError",
        (select entry from points where state='verified' order by finished_at desc limit 1) as "lastSuccess",
        (select entry from points order by finished_at desc limit 1) as "lastAttempt"
        from installation i left join backup_schedule s on s.singleton`);
    const disk = await statfs(root);
    return backupStatus.parse({
        ...rows[0],
        availableBytes: disk.bavail * disk.bsize,
    });
}
export const backupRoutes = new Hono<Environment>();
backupRoutes.get("/backups", async (c) =>
    c.json(
        await authorized(c, async (client, actor) => {
            if (!actor.localOwner) forbidden();
            return status(client, c.get("db").root);
        }),
    ),
);
backupRoutes.post("/backups/schedule", async (c) => {
    const data = await input(c, changeSchedule);
    return c.json(
        await authorized(c, async (client, actor) => {
            if (!actor.localOwner) forbidden();
            await client.query("select pg_advisory_xact_lock(21037,3)");
            const current = await client.query(
                "select to_json(next_at) as due from backup_schedule for update",
            );
            if ((current.rows[0]?.due ?? null) !== data.expectedNext)
                throw new Rejection(
                    409,
                    "SCHEDULE_STALE",
                    "备份计划已有更新，请刷新后重试",
                );
            await client.query(
                `insert into backup_schedule(interval_minutes,next_at) values($1,clock_timestamp()+make_interval(mins=>$2))
            on conflict(singleton) do update set interval_minutes=excluded.interval_minutes,next_at=excluded.next_at`,
                [data.intervalMinutes, data.runNow ? 0 : data.intervalMinutes],
            );
            await audit(client, {
                actorId: actor.id,
                workspaceId: null,
                resourceId: c.get("db").id,
                command: "backup.schedule",
                details: { minutes: data.intervalMinutes, runNow: data.runNow },
            });
            return status(client, c.get("db").root);
        }),
    );
});

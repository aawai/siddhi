import { buildIdentity } from "../build.ts";
import { Hono, type MiddlewareHandler } from "hono";
import {
    backupError,
    diagnosticBundle,
    diagnosticLimit,
    diagnosticWindow,
    requestError,
    type DiagnosticError,
} from "../../shared/diagnostics.ts";
import { authorized, input } from "../api.ts";
import type { Environment } from "../app.ts";
import { audit, forbidden, Rejection } from "../write.ts";

export function diagnostics() {
    // Keep only server-created IDs, never client operation IDs or log records.
    const ring: DiagnosticError[] = [];
    let cursor = 0;
    const capture: MiddlewareHandler<Environment> = async (c, next) => {
        await next();
        const status = c.res.status;
        if (status < 400) return;
        const code = c.get("errorCode");
        ring[cursor] = {
            at: new Date().toISOString(),
            requestId: c.get("requestId"),
            status,
            code:
                requestError.options.find((value) => value === code) ?? "OTHER",
        };
        cursor = (cursor + 1) % diagnosticLimit;
    };
    const routes = new Hono<Environment>();
    routes.post("/diagnostics", async (c) => {
        const { minutes } = await input(c, diagnosticWindow);
        if (new URL(c.req.url).search)
            throw new Rejection(400, "INVALID_INPUT", "请仅指定诊断时段");
        const bundle = await authorized(c, async (client, actor) => {
            if (!actor.localOwner) forbidden();
            const now = Date.now();
            const from = new Date(now - minutes * 60_000).toISOString();
            const until = new Date(now).toISOString();
            const errors: DiagnosticError[] = [];
            for (let i = 1; i <= ring.length; i++) {
                const entry = ring[(cursor + ring.length - i) % ring.length];
                if (entry.at >= from && entry.at <= until) errors.push(entry);
            }
            const bounds = [from, until, diagnosticLimit];
            const backups = await client.query(
                `select b.finished_at as at, b.trigger_kind as kind, coalesce(d.target, 'local') as target,
                    b.state as result, case when b.error_code is null then null
                        when b.error_code = any($4::text[]) then b.error_code else 'OTHER' end as code
                 from backups b left join backup_destinations d on d.backup_id=b.id
                 where b.finished_at between $1 and $2 and b.state in ('verified','failed')
                 union all select last_at,'schedule','unknown','failed',
                        case when last_error=any($4::text[]) then last_error else 'OTHER' end
                  from backup_schedule where last_error is not null and last_at between $1 and $2
                 order by at desc limit $3`,
                [...bounds, backupError.options],
            );
            // Never return audit details (including review text, receipts and
            // account IDs). The switch itself is recorded only in recoveries.
            const recovery = await client.query(
                `select created_at as at, substring(command from 10) as step,
                    case when command = 'recovery.publication' then
                             case when details @> '{"outcome":"success"}' then 'success' else 'failed' end
                         when command <> 'recovery.orders' then 'completed'
                         when details @> '{"verified":true}' then 'verified' else 'frozen' end as result
                 from audit where command in ('recovery.freeze','recovery.resume','recovery.orders','recovery.charges','recovery.publication')
                    and created_at between $1 and $2
                 union all select switch_at, 'switch', 'completed' from recoveries where switch_at between $1 and $2
                 order by at desc limit $3`,
                bounds,
            );
            const version = await client.query(
                "select current_setting('server_version_num')::int as postgres",
            );
            const requestId = c.get("requestId");
            const result = diagnosticBundle.parse({
                requestId,
                from,
                until,
                build: {
                    ...(await buildIdentity()),
                    postgres: version.rows[0].postgres,
                },
                errors,
                backups: backups.rows.map((row) => ({
                    ...row,
                    at: row.at.toISOString(),
                })),
                recovery: recovery.rows.map((row) => ({
                    ...row,
                    at: row.at.toISOString(),
                })),
            });
            await audit(client, {
                actorId: actor.id,
                workspaceId: null,
                resourceId: c.get("db").id,
                command: "diagnostics.export",
                details: { requestId, from, until },
            });
            return result;
        });
        c.header(
            "Content-Disposition",
            'attachment; filename="siddhi-diagnostics.json"',
        );
        return c.json(bundle);
    });
    return { capture, routes };
}

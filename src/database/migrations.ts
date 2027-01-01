import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Pool } from "pg";
import { pinRetired } from "./retained.ts";
import { migrateLocked, migrationsPending } from "./history.ts";
import { backupReceipt, registerMigration } from "./backup.ts";
import { failure } from "./storage.ts";
import { prepareRestore } from "./isolation.ts";
import type { DatabaseTarget } from "./target.ts";
import type { Keys } from "./pool.ts";

// Older installations can predate signatures and metering. Require their
// existing facts to survive the migration, not just a successful pg_restore.
async function facts(pool: Pool) {
    const {
        rows: [schema],
    } = await pool.query(
        "select to_regclass('public.signatures') is not null as signatures, to_regclass('public.execution_orders') is not null as orders",
    );
    const signatures = schema.signatures
        ? (
              await pool.query(
                  "select count(*) as total, count(*) filter (where verdict='accepted') as accepted from signatures",
              )
          ).rows[0]
        : { total: "0", accepted: "0" };
    const orders = schema.orders
        ? (
              await pool.query(
                  'select state, count(*) as total, sum(reserved_micros) as reserved, sum(actual_micros) as actual from execution_orders group by state order by state collate "C"',
              )
          ).rows
        : [];
    return JSON.stringify({ signatures, orders });
}

// The root lock is held; no API, dispatcher or cleanup job is running. The
// original pool is never handed to a pending migration. A durable switch may
// only name a second, stopped, read/write-verified import of this exact backup.
export async function migrateExisting(
    db: DatabaseTarget,
    keys: Keys,
    safeMode: boolean,
    update: boolean,
) {
    const pending = await migrationsPending(db.pool);
    if (!pending && !update && db.pgMajor !== 18) {
        await migrateLocked(db.pool);
        return;
    }
    if (safeMode) throw failure("RECOVERY_REQUIRED");
    const receipt = await backupReceipt(db, "migration");
    const before = await facts(db.pool);
    if (db.generation > 1) await pinLegacyClusters(db);
    const stage = await prepareRestore(db, keys, receipt.point.id, {
        async upgrade(pool, point) {
            if (
                JSON.stringify(receipt.point) !== JSON.stringify(point) ||
                before !== (await facts(pool))
            )
                throw failure("UPDATE_VERIFY_FAILED");
            await registerMigration(pool, receipt);
            // The snapshot cannot contain its own receipt. Read it back, with
            // the exact verified external destination, before closing the copy.
            const saved = await pool.query(
                `select 1 from backups b left join backup_destinations d on d.backup_id=b.id
              where b.id=$1 and b.installation_id=$2 and b.generation=$3 and b.state='verified'
                and b.trigger_kind='migration' and b.checksum=$4
                and d.target is not distinct from $5 and d.destination is not distinct from $6`,
                [
                    point.id,
                    db.id,
                    db.generation,
                    point.checksum,
                    receipt.external?.type ?? null,
                    receipt.external?.hash ?? null,
                ],
            );
            if (saved.rowCount !== 1) throw failure("UPDATE_VERIFY_FAILED");
        },
    });
    await pinRetired(db.pool, db.root, db.id, stage.stage);
    return stage;
}

// Only the first migration from a pre-attachment installation can establish
// an empty inventory. A restored old archive on a newer store cannot.
async function pinLegacyClusters(db: DatabaseTarget) {
    const roots = await readdir(db.root);
    if ((await readdir(join(db.root, "objects"))).length) return;
    const { rows } = await db.pool.query(
        "select to_regclass('public.attachments') is null as legacy",
    );
    if (!rows[0].legacy) return;
    const journal = new Set(await readdir(join(db.root, "journal")));
    for (const dir of roots) {
        const match = /^pgdata\.before-([1-9]\d*)$/.exec(dir);
        if (!match) continue;
        const generation = Number(match[1]);
        if (
            generation >= 2 &&
            generation <= db.generation &&
            !journal.has("retained-" + generation + ".json")
        ) {
            await pinRetired(db.pool, db.root, db.id, generation);
        }
    }
}

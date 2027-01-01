import type { Pool } from "pg";
import { matchRetired } from "../metering/restore.ts";
import { migrationsPending, migrateLocked } from "./history.ts";
import { restoreBackup, type Manifest } from "./archive.ts";
import { verifyReferences, restoreObjects } from "./objects.ts";
import { freezeAccess } from "./recovery-access.ts";
import { launchCluster } from "./cluster.ts";
import { initialise, connect, verifyIdentity, type Keys } from "./pool.ts";
import { failure } from "./storage.ts";
import { reserveStage, discardStage, stagedData } from "./stages.ts";
import type { DatabaseTarget } from "./target.ts";

export async function prepareRestore(
    db: DatabaseTarget,
    keys: Keys,
    backupId: string,
    mode:
        | "verify"
        | "restore"
        | { upgrade: (pool: Pool, point: Manifest) => Promise<void> },
    archiveRoot = db.root,
) {
    const stage = await reserveStage(db.root, db.id);
    const pgdata = stagedData(db.root, stage);
    let preserve = false;
    try {
        const cluster = await launchCluster({
            pgdata,
            initialize: true,
            password: keys.admin,
        });
        const { host, port, systemId } = cluster;
        let plan;
        try {
            await initialise(host, port, keys);
            const { pool, connection } = connect(host, port, keys);
            try {
                const manifest = await restoreBackup(
                    archiveRoot === db.root ? db : { ...db, root: archiveRoot },
                    backupId,
                    connection,
                );
                const record = await verifyIdentity(
                    pool,
                    db.id,
                    manifest.pgMajor,
                );
                if (record.pg_major === 18) {
                    // Only this fresh PG19 copy receives the new major. Never
                    // open the original data files with the new binaries.
                    await pool.query(
                        "update installation set pg_major=19 where id=$1 and pg_major=18",
                        [db.id],
                    );
                    await pool.query(
                        "alter table installation alter column pg_major set default 19",
                    );
                }
                if (
                    record.generation !== manifest.generation ||
                    record.generation > db.generation ||
                    record.safe_mode
                )
                    throw failure("BACKUP_GENERATION_MISMATCH");
                // The live data stays untouched if this historical schema cannot upgrade.
                await migrationsPending(pool);
                await migrateLocked(pool);
                await verifyReferences(pool, manifest);
                const missingOwner =
                    await pool.query(`select where exists(select from accounts) and not exists (
                    select from accounts a join workspaces w on w.personal_owner=a.id
                    join members m on m.workspace_id=w.id and m.user_id=a.id
                    where a.local_owner and a.disabled_at is null and m.active and m.role='owner')`);
                if (missingOwner.rowCount) throw failure("UNRECOVERABLE_OWNER");
                const counts = await pool.query<{
                    documents: number;
                    candidates: number;
                    signatures: number;
                }>(
                    "select (select count(*)::int from documents) documents,(select count(*)::int from candidates) candidates,(select count(*)::int from signatures) signatures",
                );
                const upgrading = typeof mode === "object";
                const generation = upgrading
                    ? db.generation
                    : db.generation + 1;
                if (upgrading) {
                    if (record.generation !== generation)
                        throw failure("BACKUP_GENERATION_MISMATCH");
                    await mode.upgrade(pool, manifest);
                } else {
                    // Verification rehearses the actual freeze in the disposable copy.
                    await freezeAccess(
                        {
                            root: db.root,
                            id: db.id,
                            generation: record.generation,
                            pool,
                            connection,
                        },
                        manifest,
                        generation,
                    );
                }
                const ready = await verifyIdentity(pool, db.id);
                if (
                    ready.generation !== generation ||
                    ready.safe_mode !== !upgrading
                )
                    throw failure(
                        upgrading ? "UPDATE_VERIFY_FAILED" : "FREEZE_FAILED",
                    );
                plan = {
                    stage,
                    systemId,
                    generation,
                    manifest,
                    counts: counts.rows[0],
                };
            } finally {
                await pool.end();
            }
        } finally {
            await cluster.stop();
        }
        if (mode !== "verify") await restoreObjects(db.root, plan.manifest);
        preserve = mode !== "verify";
        return plan;
    } finally {
        if (!preserve) await discardStage(db.root, db.id, stage);
    }
}

// Compare against the last state after draining, not an earlier snapshot taken
// while writes were still possible. Nothing can switch until this copy stops.
export async function reconcileStage(
    source: Pool,
    target: DatabaseTarget,
    keys: Keys,
    stage: string,
    replacement: string,
    previousSystemId: string,
) {
    const cluster = await launchCluster({
        pgdata: stagedData(target.root, stage),
        password: keys.admin,
        initialize: false,
        systemId: replacement,
    });
    try {
        const { pool } = connect(cluster.host, cluster.port, keys);
        try {
            await matchRetired(source, pool, target, previousSystemId);
        } finally {
            await pool.end();
        }
    } finally {
        await cluster.stop();
    }
}

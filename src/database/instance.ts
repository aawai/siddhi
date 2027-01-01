import { homedir } from "node:os";
import { access, constants, readFile } from "node:fs/promises";
import { pgRoot, verifyInstallation } from "./runtime.ts";
import { join } from "node:path";
import type pg from "pg";
import { initialise, connect, verifyIdentity } from "./pool.ts";
import { fileCleanup } from "./target.ts";
import { finishSwitch, beginSwitch } from "./switch.ts";
import { prepareRestore, reconcileStage } from "./isolation.ts";
import { pinRetired } from "./retained.ts";
import { migrateExisting } from "./migrations.ts";
import { reclaimStages } from "./stages.ts";
import { assertMigrationRoot, migrateLocked } from "./history.ts";
import { launchCluster } from "./cluster.ts";
import state from "./state.sql";
import {
    errorCode,
    failure,
    installation,
    lockRoot,
    markInstalled,
} from "./storage.ts";

export function dataDirectory() {
    return (
        process.env.SIDDHI_DATA || join(homedir(), ".local", "share", "siddhi")
    );
}

export async function openDatabase(
    directory = dataDirectory(),
    purpose: "service" | "admin" = "service",
) {
    const boot = purpose === "service";
    if (process.getuid?.() === 0) throw failure("UNPRIVILEGED_USER_REQUIRED");
    try {
        if (process.platform === "linux")
            await access("/usr/bin/setpriv", constants.X_OK);
        verifyInstallation(pgRoot);
    } catch (error) {
        throw failure("PG_RUNTIME_UNAVAILABLE", error);
    }
    await assertMigrationRoot();
    const { root, release } = await lockRoot(directory, boot);
    let cluster: Awaited<ReturnType<typeof launchCluster>> | undefined;
    let pool: pg.Pool | undefined;
    let stopping: Promise<void> | undefined;
    async function close(
        afterStop?: () => Promise<void>,
        afterDrain?: () => Promise<void>,
    ) {
        try {
            try {
                await pool?.end();
                if (pool) await fileCleanup.get(pool)?.pending;
                await afterDrain?.();
            } finally {
                await cluster?.stop();
            }
            await afterStop?.();
        } finally {
            await release();
        }
    }
    try {
        await finishSwitch(root);
        const {
            keys,
            pgdata,
            id: existing,
            systemId,
            switchedAt,
        } = await installation(root, boot);
        if (existing) await reclaimStages(root, existing);
        const running = (cluster = await launchCluster({
            pgdata,
            initialize: existing === null,
            password: keys.admin,
            systemId,
        }));
        const { host, port } = running;
        if (!existing) await initialise(host, port, keys);
        const { pool: db, connection } = connect(host, port, keys);
        pool = db;
        fileCleanup.set(db, { root });
        const before = existing ? await verifyIdentity(db, existing) : null;
        // Administrative recovery may be necessary precisely because an upgrade failed.
        if (boot)
            try {
                if (before)
                    await migrateExisting(
                        {
                            root,
                            id: before.id,
                            pool: db,
                            connection,
                            generation: before.generation,
                        },
                        before.safe_mode,
                    );
                else await migrateLocked(db);
            } catch (error) {
                throw failure("MIGRATION_FAILED", error);
            }
        if (!existing)
            await db.query("insert into installation default values");
        const current = await state.run(db);
        if (
            !current ||
            current.pg_major !== 19 ||
            current.format_version !== 1 ||
            (existing && existing !== current.id)
        )
            throw failure("IDENTITY_MISMATCH");
        if (!existing) await markInstalled(root, current.id, running.systemId);
        const { id, generation, safe_mode: safeMode } = current;
        if (safeMode && switchedAt)
            await db.query(
                "update recoveries set switch_at=$1 where generation=$2 and installation_id=$3 and switch_at is null",
                [switchedAt, generation, id],
            );
        const target = { root, id, generation, connection, pool: db };
        async function liveCluster() {
            if (stopping || !running.running()) return false;
            try {
                // Smart shutdown rejects new sessions while pooled sessions still answer.
                const status = (
                    await readFile(join(pgdata, "postmaster.pid"), "utf8")
                ).split("\n");
                if (
                    Number(status[0]) !== running.pid ||
                    status[7]?.trim() !== "ready"
                )
                    return false;
                const live = await verifyIdentity(db, id);
                return (
                    live.generation === generation &&
                    live.safe_mode === safeMode
                );
            } catch (error) {
                console.error(
                    JSON.stringify({
                        event: "database_not_ready",
                        code: errorCode(error),
                    }),
                );
                return false;
            }
        }
        return {
            ...target,
            safeMode,
            ready: async () => !safeMode && (await liveCluster()),
            async restore(backupId: string, confirm: boolean) {
                if ((safeMode && boot) || !(await liveCluster()))
                    throw failure("NOT_READY");
                const {
                    manifest,
                    stage,
                    counts,
                    systemId: replacement,
                    generation: next,
                } = await prepareRestore(target, keys, backupId, confirm);
                if (confirm) {
                    if (stopping) throw failure("DRAINING");
                    stopping = close(
                        async () => {
                            await beginSwitch(root, {
                                installationId: id,
                                generation: next,
                                previous: running.systemId,
                                replacement,
                                stage,
                            });
                            await finishSwitch(root);
                        },
                        async () => {
                            const { pool: reader } = connect(host, port, keys);
                            try {
                                await pinRetired(reader, root, id, next);
                                await reconcileStage(
                                    reader,
                                    target,
                                    keys,
                                    stage,
                                    replacement,
                                    running.systemId,
                                );
                            } finally {
                                await reader.end();
                            }
                        },
                    );
                    await stopping;
                }
                return { manifest, counts, switched: confirm };
            },
            stop() {
                return (stopping ??= close());
            },
        };
    } catch (error) {
        await close();
        throw error;
    }
}
export type Database = Awaited<ReturnType<typeof openDatabase>>;

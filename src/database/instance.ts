import { homedir } from "node:os";
import { buildIdentity } from "../build.ts";
import type { PgMajor } from "./distributions.ts";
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
import {
    assertMigrationRoot,
    migrateLocked,
    migrationsPending,
} from "./history.ts";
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
    purpose: "service" | "admin" | "update" = "service",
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
        const identity = await buildIdentity(purpose === "update");
        const build =
            identity.source === "src/app.ts" ? undefined : identity.sha256;
        // A restart may be finishing an update whose durable intent already
        // commits the verified replacement. Do not take another backup, even
        // when this invocation is explicitly ./update.
        const resumed = await finishSwitch(root);
        let updated: { from: PgMajor; backupId: string } | undefined =
            resumed?.build === build ? resumed : undefined;
        for (;;) {
            const {
                keys,
                pgdata,
                id: existing,
                systemId,
                switchedAt,
                pgMajor,
                build: installed,
                updated: receipt,
            } = await installation(root, boot && !updated);
            if (existing && !updated) await reclaimStages(root, existing);
            const running = (cluster = await launchCluster({
                pgdata,
                pgMajor,
                initialize: existing === null,
                password: keys.admin,
                systemId,
            }));
            const { host, port } = running;
            if (!existing) await initialise(host, port, keys);
            const { pool: db, connection } = connect(host, port, keys);
            pool = db;
            fileCleanup.set(db, { root });
            const before = existing
                ? await verifyIdentity(db, existing, pgMajor)
                : null;
            // Administrative recovery must remain possible after a failed update.
            if (purpose !== "admin" && !updated) {
                try {
                    if (!before) await migrateLocked(db);
                    else {
                        const next = await migrateExisting(
                            {
                                root,
                                id: before.id,
                                pool: db,
                                connection,
                                generation: before.generation,
                                pgMajor,
                            },
                            keys,
                            before.safe_mode,
                            (purpose === "update" &&
                                (!receipt || build !== installed)) ||
                                (build !== undefined && installed !== build),
                        );
                        if (next) {
                            // No root unlock between draining the previous instance,
                            // committing the switch and reopening the verified copy.
                            await db.end();
                            pool = undefined;
                            await running.stop();
                            cluster = undefined;
                            await beginSwitch(root, {
                                installationId: before.id,
                                generation: before.generation,
                                previous: running.systemId,
                                replacement: next.systemId,
                                stage: next.stage,
                                update: {
                                    from: pgMajor,
                                    // A normal source boot only hashes the checkout
                                    // when it actually performs an upgrade.
                                    build:
                                        build ??
                                        (await buildIdentity(true)).sha256,
                                    backupId: next.manifest.id,
                                },
                            });
                            updated = await finishSwitch(root);
                            continue;
                        }
                    }
                } catch (error) {
                    throw failure("MIGRATION_FAILED", error);
                }
            }
            if (updated && purpose !== "admin") {
                if (await migrationsPending(db))
                    throw failure("INCOMPLETE_MIGRATION");
                await migrateLocked(db);
            }
            // A retry can arrive after removing the intent but before the
            // first updater printed its result. Return the installed receipt.
            if (purpose === "update" && build === installed)
                updated ??= receipt;
            if (!existing)
                await db.query("insert into installation default values");
            const current = await state.run(db);
            if (
                !current ||
                current.pg_major !== pgMajor ||
                (purpose !== "admin" && pgMajor !== 19) ||
                current.format_version !== 1 ||
                (existing && existing !== current.id)
            )
                throw failure("IDENTITY_MISMATCH");
            if (!existing)
                await markInstalled(root, current.id, running.systemId, {
                    build,
                });
            const { id, generation, safe_mode: safeMode } = current;
            if (safeMode && switchedAt)
                await db.query(
                    "update recoveries set switch_at=$1 where generation=$2 and installation_id=$3 and switch_at is null",
                    [switchedAt, generation, id],
                );
            const target = {
                root,
                id,
                generation,
                connection,
                pool: db,
                pgMajor,
            };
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
                    const live = await verifyIdentity(db, id, pgMajor);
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
                build: identity,
                updated,
                safeMode,
                ready: async () => !safeMode && (await liveCluster()),
                async restore(backupId: string, confirm: boolean) {
                    if (
                        pgMajor !== 19 ||
                        (safeMode && boot) ||
                        !(await liveCluster())
                    )
                        throw failure("NOT_READY");
                    const {
                        manifest,
                        stage,
                        counts,
                        systemId: replacement,
                        generation: next,
                    } = await prepareRestore(
                        target,
                        keys,
                        backupId,
                        confirm ? "restore" : "verify",
                    );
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
                                const { pool: reader } = connect(
                                    host,
                                    port,
                                    keys,
                                );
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
        }
    } catch (error) {
        await close();
        throw error;
    }
}
export type Database = Awaited<ReturnType<typeof openDatabase>>;

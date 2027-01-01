import assert from "node:assert/strict";
import { copyFile, mkdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { startBackups } from "../../src/backups/schedule.ts";
import { buildIdentity } from "../../src/build.ts";
import { launchCluster } from "../../src/database/cluster.ts";
import { migrateLocked } from "../../src/database/history.ts";
import type { Database } from "../../src/database/instance.ts";
import {
    connect,
    initialise,
    verifyIdentity,
} from "../../src/database/pool.ts";
import {
    failure,
    installation,
    lockRoot,
    markInstalled,
} from "../../src/database/storage.ts";
import { fileCleanup } from "../../src/database/target.ts";
import { startLeaseClock } from "../../src/execution-clock.ts";
import { startInbox } from "../../src/inbox/dispatch.ts";
import { reconcileInterrupted } from "../../src/metering/recovery.ts";
import { abandonHosted } from "../../src/models/control.ts";
import { rebuildMissing } from "../../src/search/index.ts";

// Only the driving clients are from this revision. Resolve every relative
// application import (HTTP handlers, storage, orders and the backup writer)
// against the actual, unmodified predecessor distribution.
export async function previousSample(
    t: TestContext,
    pkg: string,
    root: string,
    dir: string,
) {
    const tree = join(dir, "clients");
    const cwd = process.cwd();
    await mkdir(tree, { mode: 0o700 });
    try {
        for (const path of ["src", "shared"])
            await symlink(join(pkg, path), join(tree, path));
        // The out-of-process private node SDK is not part of a server release.
        await symlink(join(cwd, "scripts"), join(tree, "scripts"));
        for (const sub of ["lab", "support"])
            await mkdir(join(tree, "tests", sub), { recursive: true });
        for (const path of [
            "lab/continuity-sample",
            "support/database",
            "support/delivery",
            "support/execution",
            "support/identity",
            "support/metering",
        ]) {
            const file = join("tests", path + ".ts");
            await copyFile(join(cwd, file), join(tree, file));
        }
        // Reylo resolves the lock, query snapshots and migrations from cwd.
        process.chdir(pkg);
        const { openDatabase } = await import(
            pathToFileURL(join(pkg, "src/database/instance.ts")).href
        );
        const { continuitySample }: typeof import("./continuity-sample.ts") =
            await import(
                pathToFileURL(join(tree, "tests/lab/continuity-sample.ts")).href
            );
        const old = await openDatabase(root);
        try {
            return await continuitySample(t, old, dir);
        } finally {
            await old.stop();
        }
    } finally {
        process.chdir(cwd);
        await rm(tree, { recursive: true });
    }
}

// There was never a PG 18 distribution. This is the native PG 18 sample
// service, both before and after failures. It knows only its own data path;
// it cannot resume an upgrade, reclaim stages or repair a candidate marker.
export async function pg18Service<T>(
    directory: string,
    create: boolean,
    use: (db: Database) => Promise<T>,
) {
    const { root, release } = await lockRoot(directory, create);
    try {
        const info = await installation(root, create);
        assert.equal(info.id === null, create);
        if (!create) assert.equal(info.pgMajor, 18);
        const { pgdata, keys, systemId } = info;
        const cluster = await launchCluster({
            pgdata,
            pgMajor: 18,
            systemId,
            initialize: create,
            password: keys.admin,
        });
        try {
            const { host, port } = cluster;
            if (create) await initialise(host, port, keys);
            const { pool, connection } = connect(host, port, keys);
            const drains: Array<() => Promise<void>> = [];
            fileCleanup.set(pool, { root });
            try {
                if (create) {
                    await migrateLocked(pool);
                    const {
                        rows: [record],
                    } = await pool.query(
                        "insert into installation(pg_major) values(18) returning id",
                    );
                    await markInstalled(root, record.id, cluster.systemId, {
                        pgMajor: 18,
                    });
                }
                const { id } = await installation(root, false);
                assert.ok(id);
                const { generation, safe_mode } = await verifyIdentity(
                    pool,
                    id,
                    18,
                );
                assert.equal(safe_mode, false);
                const db: Database = {
                    root,
                    id,
                    pool,
                    connection,
                    pgMajor: 18,
                    generation,
                    safeMode: false,
                    build: await buildIdentity(),
                    updated: undefined,
                    ready: async () =>
                        cluster.running() &&
                        !(await verifyIdentity(pool, id, 18)).safe_mode,
                    async restore() {
                        throw failure("UNSUPPORTED_DATABASE_VERSION");
                    },
                    stop: cluster.stop,
                };
                await reconcileInterrupted(db);
                await abandonHosted(db);
                await rebuildMissing(pool);
                drains.push(
                    startInbox(pool),
                    startBackups(db),
                    startLeaseClock(pool),
                );
                return await use(db);
            } finally {
                await Promise.all(drains.map((stop) => stop()));
                await pool.end();
                await fileCleanup.get(pool)?.pending;
            }
        } finally {
            await cluster.stop();
        }
    } finally {
        await release();
    }
}

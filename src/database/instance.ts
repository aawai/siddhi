import { homedir } from "node:os";
import { access, constants, readFile } from "node:fs/promises";
import { pgRoot, verifyInstallation } from "./runtime.ts";
import { join } from "node:path";
import pg from "pg";
import { migrate } from "reylo";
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

async function initializeDatabase(
    host: string,
    port: number,
    keys: { application: string; admin: string },
) {
    const admin = new pg.Client({
        host,
        port,
        user: "siddhi_admin",
        database: "postgres",
        password: keys.admin,
        ssl: false,
        options: "-c client_min_messages=warning",
        connectionTimeoutMillis: 5000,
    });
    admin.on("error", (error) =>
        console.error(
            JSON.stringify({
                event: "bootstrap_connection",
                code: errorCode(error),
            }),
        ),
    );
    await admin.connect();
    try {
        await admin.query(
            "create role siddhi login nosuperuser nocreatedb nocreaterole password " +
                pg.escapeLiteral(keys.application),
        );
        await admin.query("create database siddhi owner siddhi");
    } finally {
        await admin.end();
    }
}

async function verifyIdentity(pool: pg.Pool, id: string) {
    const current = await state.run(pool);
    if (
        !current ||
        current.id !== id ||
        current.pg_major !== 19 ||
        current.format_version !== 1
    )
        throw failure("IDENTITY_MISMATCH");
    return current;
}

export async function openDatabase(directory = dataDirectory()) {
    if (process.getuid?.() === 0) throw failure("UNPRIVILEGED_USER_REQUIRED");
    try {
        await access("/usr/bin/setpriv", constants.X_OK);
        verifyInstallation(pgRoot);
    } catch (error) {
        throw failure("PG_RUNTIME_UNAVAILABLE", error);
    }
    const { root, release } = await lockRoot(directory);
    let cluster: Awaited<ReturnType<typeof launchCluster>> | undefined;
    let pool: pg.Pool | undefined;
    async function close() {
        try {
            await pool?.end();
        } finally {
            try {
                await cluster?.stop();
            } finally {
                await release();
            }
        }
    }
    try {
        const {
            keys,
            pgdata,
            id: existing,
            systemId,
        } = await installation(root);
        cluster = await launchCluster({
            pgdata,
            initialize: existing === null,
            password: keys.admin,
            systemId,
        });
        const { host, port } = cluster;
        if (!existing) await initializeDatabase(host, port, keys);
        const connection = {
            host,
            port,
            user: "siddhi",
            database: "siddhi",
            password: keys.application,
            ssl: false,
            options: "-c client_min_messages=warning",
            connectionTimeoutMillis: 3000,
            statement_timeout: 15000,
            lock_timeout: 1500,
            query_timeout: 18000,
        };
        const db = (pool = new pg.Pool(connection));
        db.on("error", (error) =>
            console.error(
                JSON.stringify({
                    event: "database_connection",
                    code: errorCode(error),
                }),
            ),
        );
        if (existing) await verifyIdentity(db, existing);
        try {
            await migrate(db);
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
        if (!existing) await markInstalled(root, current.id, cluster.systemId);
        const { id, generation, safe_mode: safeMode } = current;
        let stopping: Promise<void> | undefined;
        return {
            root,
            id,
            generation,
            safeMode,
            connection,
            pool: db,
            async ready() {
                if (stopping || safeMode || !cluster?.running()) return false;
                try {
                    // A smart shutdown refuses new connections while existing pooled sessions still answer.
                    const status = (
                        await readFile(join(pgdata, "postmaster.pid"), "utf8")
                    ).split("\n");
                    if (
                        Number(status[0]) !== cluster.pid ||
                        status[7]?.trim() !== "ready"
                    )
                        return false;
                    const live = await verifyIdentity(db, id);
                    return live.generation === generation && !live.safe_mode;
                } catch (error) {
                    console.error(
                        JSON.stringify({
                            event: "database_not_ready",
                            code: errorCode(error),
                        }),
                    );
                    return false;
                }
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

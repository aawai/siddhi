import { homedir } from "node:os";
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
        connectionTimeoutMillis: 5000,
    });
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
    if (!current || current.id !== id || current.pg_major !== 19)
        throw failure("IDENTITY_MISMATCH");
    return current;
}

export async function openDatabase(directory = dataDirectory()) {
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
        const { keys, pgdata, id: existing } = await installation(root);
        cluster = await launchCluster({
            pgdata,
            initialize: existing === null,
            password: keys.admin,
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
            connectionTimeoutMillis: 5000,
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
            (existing && existing !== current.id)
        )
            throw failure("IDENTITY_MISMATCH");
        if (!existing) await markInstalled(root, current.id);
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
                if (stopping || safeMode) return false;
                try {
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

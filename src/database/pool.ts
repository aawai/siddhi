import pg from "pg";
import type { PgMajor } from "./distributions.ts";
import state from "./state.sql";
import { errorCode, failure } from "./storage.ts";
export type Keys = { application: string; admin: string };
export async function initialise(host: string, port: number, keys: Keys) {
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

export async function verifyIdentity(
    pool: pg.Pool,
    id: string,
    pgMajor: PgMajor = 19,
) {
    const current = await state.run(pool);
    if (
        !current ||
        current.id !== id ||
        current.pg_major !== pgMajor ||
        current.format_version !== 1
    )
        throw failure("IDENTITY_MISMATCH");
    return current;
}

export function connect(host: string, port: number, keys: Keys) {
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
    const db = new pg.Pool(connection);
    db.on("error", (error) =>
        console.error(
            JSON.stringify({
                event: "database_connection",
                code: errorCode(error),
            }),
        ),
    );

    return { pool: db, connection };
}

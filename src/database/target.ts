import type { Pool } from "pg";
import type { PgMajor } from "./distributions.ts";

// Serial unlink queue per installation. A shutdown/switch drains this before
// relinquishing ownership of the data directory.
export const fileCleanup = new WeakMap<
    Pool,
    { root: string; pending?: Promise<void> }
>();

export type DatabaseTarget = {
    root: string;
    id: string;
    generation: number;
    pgMajor?: PgMajor;
    pool: Pool;
    connection: {
        host: string;
        port: number;
        user: string;
        database: string;
        password: string;
    };
};

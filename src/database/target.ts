import type { Pool } from "pg";

export type DatabaseTarget = {
    root: string;
    id: string;
    generation: number;
    pool: Pool;
    connection: {
        host: string;
        port: number;
        user: string;
        database: string;
        password: string;
    };
};

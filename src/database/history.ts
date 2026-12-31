import { readFile } from "node:fs/promises";
import type { Pool } from "pg";
import { failure } from "./storage.ts";

// Reylo accepts a newer database with a warning. A switch must never install
// something the live process will refuse to open on its next boot.
export async function migrationsPending(pool: Pool) {
    const lock = await readFile(
        new URL("../../reylo/reylo.lock", import.meta.url),
        "utf8",
    );
    const expected = Array.from(
        lock.matchAll(/^\s*- name: (.+\.sql)$/gm),
        (m) => m[1],
    );
    const { rows } = await pool.query<{ name: string }>(
        "select name from __reylo_migrations order by applied_at,name",
    );
    if (
        !expected.length ||
        !rows.length ||
        rows.some(({ name }, i) => expected[i] !== name)
    )
        throw failure("UNSUPPORTED_MIGRATION_HISTORY");
    return rows.length < expected.length;
}

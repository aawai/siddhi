import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { pinRetired } from "./retained.ts";
import { migrateLocked, migrationsPending } from "./history.ts";
import { createBackup } from "./backup.ts";
import { failure } from "./storage.ts";
import type { DatabaseTarget } from "./target.ts";

export async function migrateExisting(db: DatabaseTarget, safeMode: boolean) {
    if (await migrationsPending(db.pool)) {
        if (safeMode) throw failure("RECOVERY_REQUIRED");
        await createBackup(db, "migration");
        if (db.generation > 1) await pinLegacyClusters(db);
    }
    await migrateLocked(db.pool);
}

// Only the first migration from a pre-attachment installation can establish
// an empty inventory. A restored old archive on a newer store cannot.
async function pinLegacyClusters(db: DatabaseTarget) {
    const roots = await readdir(db.root);
    if ((await readdir(join(db.root, "objects"))).length) return;
    const { rows } = await db.pool.query(
        "select to_regclass('public.attachments') is null as legacy",
    );
    if (!rows[0].legacy) return;
    const journal = new Set(await readdir(join(db.root, "journal")));
    for (const dir of roots) {
        const match = /^pgdata\.before-([1-9]\d*)$/.exec(dir);
        if (!match) continue;
        const generation = Number(match[1]);
        if (
            generation >= 2 &&
            generation <= db.generation &&
            !journal.has("retained-" + generation + ".json")
        ) {
            await pinRetired(db.pool, db.root, db.id, generation);
        }
    }
}

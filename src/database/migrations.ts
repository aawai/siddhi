import { migrateLocked, migrationsPending } from "./history.ts";
import { createBackup } from "./backup.ts";
import { failure } from "./storage.ts";
import type { DatabaseTarget } from "./target.ts";

export async function migrateExisting(db: DatabaseTarget, safeMode: boolean) {
    if (await migrationsPending(db.pool)) {
        if (safeMode) throw failure("RECOVERY_REQUIRED");
        await createBackup(db, "migration");
    }
    await migrateLocked(db.pool);
}

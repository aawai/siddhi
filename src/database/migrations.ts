import { migrationsPending } from "./history.ts";
import { migrate } from "reylo";
import { createBackup } from "./archive.ts";
import { prepareRestore } from "./isolation.ts";
import { failure } from "./storage.ts";
import type { DatabaseTarget } from "./target.ts";
import type { Keys } from "./pool.ts";

export async function migrateExisting(
    db: DatabaseTarget,
    keys: Keys,
    safeMode: boolean,
) {
    if (await migrationsPending(db.pool)) {
        if (safeMode) throw failure("RECOVERY_REQUIRED");
        const point = await createBackup(db, "migration");
        await prepareRestore(db, keys, point.id, false);
    }
    await migrate(db.pool);
}

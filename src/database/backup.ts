import { snapshot, type Manifest } from "./archive.ts";
import { prepareRestore } from "./isolation.ts";
import { errorCode, failure, installation } from "./storage.ts";
import type { DatabaseTarget } from "./target.ts";

export async function createBackup(
    db: DatabaseTarget,
    kind: Manifest["kind"],
): Promise<Manifest> {
    const result = await db.pool.query<{ id: string; recording: boolean }>(
        `select uuidv7() as id, to_regclass('public.backups') is not null as recording`,
    );
    const { id, recording } = result.rows[0]!;
    if (!recording && kind !== "migration")
        throw failure("BACKUP_SCHEMA_REQUIRED");
    const createdAt = new Date().toISOString();
    const info = {
        id,
        installationId: db.id,
        generation: db.generation,
        kind,
        createdAt,
    };
    async function verifiedSnapshot() {
        const point = await snapshot(db, info);
        const { keys } = await installation(db.root, false);
        await prepareRestore(db, keys, point.id, false);
        return point;
    }
    if (!recording) return verifiedSnapshot();

    // Record the outcome after pg_dump so a restored snapshot cannot contain
    // its own permanently unfinished backup record.
    let saved: Manifest | undefined;
    let reason: string | undefined;
    try {
        saved = await verifiedSnapshot();
        return saved;
    } catch (error) {
        reason = errorCode(error);
        throw error;
    } finally {
        await db.pool.query(
            `insert into backups (id, installation_id, generation, trigger_kind,
                created_at, state, checksum, error_code, finished_at)
             values ($1, $2, $3, $4, $5, $6, $7, $8, now())`,
            [
                id,
                db.id,
                db.generation,
                kind,
                createdAt,
                saved ? "verified" : "failed",
                saved?.checksum,
                reason,
            ],
        );
    }
}

import type { Pool } from "pg";
import { snapshot, type Manifest } from "./archive.ts";
import { prepareRestore } from "./isolation.ts";
import { errorCode, failure, installation } from "./storage.ts";
import type { DatabaseTarget } from "./target.ts";
import {
    backupTarget,
    destination,
    type BackupTarget,
} from "../backups/target-spec.ts";
import { publishBackup } from "../backups/transfers.ts";

type BackupInfo = Pick<
    Manifest,
    "id" | "installationId" | "generation" | "kind" | "createdAt"
>;
type Receipt = {
    point: Manifest;
    external: ReturnType<typeof destination>;
    finishedAt: Date;
};

async function record(
    pool: Pool,
    info: BackupInfo,
    checksum: string | null,
    error: string | null,
    external: Receipt["external"],
    finishedAt: Date,
) {
    const insert = `insert into backups (id,installation_id,generation,trigger_kind,created_at,state,checksum,error_code,finished_at)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict (id) do nothing`;
    const args = [
        info.id,
        info.installationId,
        info.generation,
        info.kind,
        info.createdAt,
        checksum ? "verified" : "failed",
        checksum,
        error,
        finishedAt,
    ];
    if (!external) await pool.query(insert, args);
    else
        await pool.query(
            `with point as (${insert}) insert into backup_destinations(backup_id,target,destination)
      values ($1,$10,$11) on conflict (backup_id) do nothing`,
            [...args, external.type, external.hash],
        );
}

// Pre-migration schemas may have neither table, and a cross-major dump
// cannot contain its own receipt. Use the exact target verified at capture.
export function registerMigration(pool: Pool, receipt: Receipt) {
    return record(
        pool,
        receipt.point,
        receipt.point.checksum,
        null,
        receipt.external,
        receipt.finishedAt,
    );
}

export async function backupReceipt(
    db: DatabaseTarget,
    kind: Manifest["kind"],
): Promise<Receipt> {
    const {
        rows: [{ id, recording, replicas }],
    } = await db.pool.query<{
        id: string;
        recording: boolean;
        replicas: boolean;
    }>(
        `select uuidv7() as id, to_regclass('public.backups') is not null as recording,
            to_regclass('public.backup_destinations') is not null as replicas`,
    );
    if (!recording && kind !== "migration")
        throw failure("BACKUP_SCHEMA_REQUIRED");
    const info = {
        id,
        installationId: db.id,
        generation: db.generation,
        kind,
        createdAt: new Date().toISOString(),
    };
    let target: BackupTarget | null | undefined;
    let point: Manifest;
    try {
        target = await backupTarget();
        point = await snapshot(db, info);
        const { keys } = await installation(db.root, false);
        const rehearsal = await prepareRestore(db, keys, point.id, "verify");
        if (JSON.stringify(rehearsal.manifest) !== JSON.stringify(point))
            throw failure("BACKUP_COPY_MISMATCH");
        if (target) await publishBackup(db, target, point);
    } catch (error) {
        if (recording)
            await record(
                db.pool,
                info,
                null,
                errorCode(error),
                replicas ? destination(target) : null,
                new Date(),
            );
        throw error;
    }
    const external = destination(target);
    const finishedAt = new Date();
    // An older schema must never record a verified external replica as a
    // local-only success. The new schema records it before durable cutover.
    if (recording && (replicas || !external))
        await record(db.pool, info, point.checksum, null, external, finishedAt);
    return { point, external, finishedAt };
}

export async function createBackup(db: DatabaseTarget, kind: Manifest["kind"]) {
    return (await backupReceipt(db, kind)).point;
}

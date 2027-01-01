import { constants } from "node:fs";
import { copyFile, mkdir, rename, rm, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import {
    checkFile,
    inlineImages,
    objectPath,
    privateFile,
    retainObjects,
} from "../attachments/files.ts";
import { digest } from "../../shared/documents.ts";
import { transaction } from "../write.ts";
import {
    errorCode,
    failure,
    privateDirectory,
    syncDirectory,
} from "./storage.ts";
import type { DatabaseTarget } from "./target.ts";
import type { Manifest } from "./archive.ts";

export const objectManifest = z.array(
    z.strictObject({
        digest,
        bytes: z.int().positive(),
        attachments: z.array(z.uuid()).min(1),
    }),
);
type ObjectList = z.infer<typeof objectManifest>;

async function references(db: Pool | PoolClient): Promise<ObjectList> {
    const bad =
        await db.query(`select from attachments a where a.digest is null and (
        exists(select from document_attachments d where d.attachment_id=a.id) or
        exists(select from candidate_materials c where c.attachment_id=a.id)) limit 1`);
    if (bad.rowCount) throw failure("INCOMPLETE_ATTACHMENT");
    // The AST is authoritative even when both the binding and its attachment
    // row have disappeared. Compare sets, not counts: one image can recur.
    const mismatch = await db.query(
        `select from document_revisions r where array(
            select distinct image #>> '{attrs,src}' from jsonb_path_query(r.body, 'strict $.** ? (@.type == "image")') image order by 1
        ) is distinct from array(
            select '/api/v1/attachments/' || d.attachment_id::text || '/content'
            from document_attachments d where d.document_id=r.document_id and d.revision=r.revision order by 1
        ) or exists(
            select from document_attachments d join attachments a on a.id=d.attachment_id
            where d.document_id=r.document_id and d.revision=r.revision
            and (a.document_id is distinct from d.document_id or not (a.mime=any($1::text[])) or a.digest is null)
        ) limit 1`,
        [[...inlineImages]],
    );
    if (mismatch.rowCount) throw failure("ATTACHMENT_BINDING_MISMATCH");
    const { rows } =
        await db.query(`select digest,bytes::float8 as bytes,array_agg(id order by id) as attachments
        from attachments where digest is not null group by digest,bytes order by digest`);
    return objectManifest.parse(rows);
}
async function copyVerified(
    source: string,
    target: string,
    entry: ObjectList[number],
) {
    const input = await privateFile(source);
    try {
        if ((await input.stat()).size !== entry.bytes)
            throw failure("OBJECT_SIZE_MISMATCH");
        // A hardlink would let a damaged live object also destroy its backup.
        await copyFile(
            source,
            target,
            constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
        );
    } finally {
        await input.close();
    }
    if ((await checkFile(target, entry.bytes)) !== entry.digest)
        throw failure("OBJECT_DIGEST_MISMATCH");
    const file = await privateFile(target);
    try {
        await file.sync();
    } finally {
        await file.close();
    }
}
export async function requireSpace(dir: string, bytes: bigint) {
    const stat = await statfs(dir, { bigint: true });
    if (stat.bavail * stat.bsize < bytes) throw failure("ENOSPC");
}
export async function consistentDump(
    db: DatabaseTarget,
    staging: string,
    dump: (snapshot: string) => Promise<void>,
) {
    return transaction(
        db.pool,
        async (client) => {
            await retainObjects(client);
            const { rows } = await client.query<{
                token: string;
                current: boolean;
            }>(
                "select pg_export_snapshot() token,to_regclass('public.attachments') is not null as current",
            );
            await dump(rows[0].token);
            // Pre-M2 databases are backed up before their first team migration.
            if (!rows[0].current) return [];
            const objects = await references(client);
            if (objects.length) {
                const dir = join(staging, "objects");
                await requireSpace(
                    staging,
                    objects.reduce((n, o) => n + BigInt(o.bytes), 0n),
                );
                await mkdir(dir, { mode: 0o700 });
                for (const entry of objects)
                    await copyVerified(
                        await objectPath(db.root, entry.digest),
                        join(dir, entry.digest),
                        entry,
                    );
                await syncDirectory(dir);
            }
            return objects;
        },
        true,
    );
}
export async function checkObjects(archive: string, saved: Manifest) {
    if (!saved.objects?.length) return;
    const dir = await privateDirectory(join(archive, "objects"));
    for (const entry of saved.objects)
        if (
            (await checkFile(join(dir, entry.digest), entry.bytes)) !==
            entry.digest
        )
            throw failure("OBJECT_DIGEST_MISMATCH");
}
export async function verifyReferences(db: Pool, saved: Manifest) {
    const actual = await references(db);
    if (JSON.stringify(actual) !== JSON.stringify(saved.objects ?? []))
        throw failure("ATTACHMENT_MANIFEST_MISMATCH");
}
export async function restoreObjects(root: string, saved: Manifest) {
    if (!saved.objects?.length) return;
    const backup = await privateDirectory(
        join(root, "backups", saved.id, "objects"),
    );
    for (const entry of saved.objects) {
        const dest = await objectPath(root, entry.digest, true);
        try {
            if ((await checkFile(dest, entry.bytes)) === entry.digest) continue;
        } catch (e) {
            if (!["ENOENT", "OBJECT_SIZE_MISMATCH"].includes(errorCode(e)))
                throw e;
        }
        // Restore a verified immutable digest, not an entire live directory.
        // An interrupted switch cannot remove files used by the previous DB.
        const temporary = dest + ".restore-" + crypto.randomUUID();
        try {
            await copyVerified(join(backup, entry.digest), temporary, entry);
            await rename(temporary, dest);
            await syncDirectory(dirname(dest));
        } finally {
            await rm(temporary, { force: true });
        }
    }
}

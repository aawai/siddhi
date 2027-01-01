import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { errorCode, privateDirectory } from "../database/storage.ts";
import type { DatabaseTarget } from "../database/target.ts";
import { transaction } from "../write.ts";
import { retiredObjects } from "../database/retained.ts";

const part =
    /^([1-9]\d{0,9})-([a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\.part$/;
const cas = /^[a-f0-9]{64}$/;
const day = 86400000;
async function expired(path: string, cutoff: number) {
    try {
        const s = await lstat(path);
        return (
            s.isFile() &&
            s.uid === process.getuid?.() &&
            !(s.mode & 0o077) &&
            s.mtimeMs < cutoff
        );
    } catch (e) {
        if (errorCode(e) === "ENOENT") return false;
        throw e;
    }
}
async function candidates(root: string) {
    const threshold = Date.now() - day;
    const objects = await privateDirectory(join(root, "objects"));
    const files: string[] = [];
    for (const shard of await readdir(objects)) {
        if (!/^[0-9a-f]{2}$/.test(shard)) continue;
        const dir = await privateDirectory(join(objects, shard));
        for (const id of await readdir(dir))
            if (
                id.startsWith(shard) &&
                cas.test(id) &&
                (await expired(join(dir, id), threshold))
            )
                files.push(id);
    }
    const uploads = join(root, "uploads");
    const parts: Array<{ id: string; name: string; generation: number }> = [];
    try {
        await privateDirectory(uploads);
        for (const name of await readdir(uploads)) {
            const match = part.exec(name);
            if (match && (await expired(join(uploads, name), threshold)))
                parts.push({
                    id: match[2],
                    name,
                    generation: Number(match[1]),
                });
        }
    } catch (e) {
        if (errorCode(e) !== "ENOENT") throw e;
    }
    return { files, parts };
}
export async function collectUnused(db: DatabaseTarget) {
    const { files, parts } = await candidates(db.root);
    const keep = files.length ? await retiredObjects(db.root, db.id) : null;
    // Do not queue an exclusive collector behind a long backup: otherwise
    // PostgreSQL would block newer upload readers behind the waiting writer.
    return transaction(db.pool, async (client) => {
        const lock = await client.query(
            "select pg_try_advisory_xact_lock(21037,1) as acquired",
        );
        if (!lock.rows[0].acquired) return { skipped: true, removed: 0 };
        await client.query(
            `update attachments set cancelled_at=clock_timestamp() where digest is null and cancelled_at is null
            and (generation<>$1 or updated_at<now()-interval '7 days')`,
            [db.generation],
        );
        let removed = 0;
        if (files.length && keep) {
            const { rows } = await client.query<{ digest: string }>(
                `select digest from unnest($1::text[]) as f(digest)
                where not exists(select from attachments a where a.digest=f.digest) limit 256`,
                [keep.size ? files.filter((key) => !keep.has(key)) : files],
            );
            for (const { digest } of rows) {
                const path = join(
                    db.root,
                    "objects",
                    digest.slice(0, 2),
                    digest,
                );
                if (await expired(path, Date.now() - day)) {
                    await rm(path, { force: true });
                    removed++;
                }
            }
            if (rows.length)
                await client.query(
                    "delete from storage_objects where digest=any($1::text[])",
                    [rows.map((r) => r.digest)],
                );
        }
        if (parts.length) {
            const active = await client.query<{ id: string }>(
                `select id from attachments where generation=$1 and cancelled_at is null and digest is null and id=any($2::uuid[])`,
                [db.generation, parts.map((p) => p.id)],
            );
            const retained = new Set(active.rows.map((r) => r.id));
            for (const entry of parts) {
                if (removed >= 512) break;
                if (
                    entry.generation === db.generation &&
                    retained.has(entry.id)
                )
                    continue;
                const path = join(db.root, "uploads", entry.name);
                if (await expired(path, Date.now() - day)) {
                    await rm(path, { force: true });
                    removed++;
                }
            }
        }
        return { skipped: false, removed };
    });
}

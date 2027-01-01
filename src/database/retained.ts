import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Pool } from "pg";
import { z } from "zod";
import { digest } from "../../shared/documents.ts";
import { sha256 } from "../write.ts";
import {
    errorCode,
    failure,
    privateDirectory,
    readPrivate,
    syncDirectory,
    writePrivate,
} from "./storage.ts";

const inventory = z.strictObject({
    installationId: z.uuid(),
    generation: z.int().min(2),
    objects: z.array(digest),
    checksum: digest,
});
const file = (root: string, generation: number) =>
    join(root, "journal", "retained-" + generation + ".json");

// Record exactly the completed objects of the drained cluster before switch
// intent. The directory rename and its recovery cannot bypass this barrier.
export async function pinRetired(
    pool: Pool,
    root: string,
    installationId: string,
    generation: number,
) {
    const exists = await pool.query(
        "select to_regclass('public.attachments') is not null as present",
    );
    const objects = exists.rows[0].present
        ? (
              await pool.query<{ digest: string }>(
                  "select distinct digest from attachments where digest is not null order by digest",
              )
          ).rows.map((o) => o.digest)
        : [];
    const snapshot = { installationId, generation, objects };
    const checksum = sha256(JSON.stringify(snapshot));
    const journal = await privateDirectory(join(root, "journal"));
    await writePrivate(
        file(root, generation),
        JSON.stringify({ ...snapshot, checksum }),
    );
    await syncDirectory(journal);
}

export async function retiredObjects(root: string, installationId: string) {
    try {
        return await readInventories(root, installationId);
    } catch (error) {
        const code = errorCode(error);
        if (!(
            error instanceof SyntaxError ||
            error instanceof z.ZodError ||
            [
                "ENOENT",
                "EACCES",
                "EPERM",
                "ENOTDIR",
                "UNSAFE_PERMISSIONS",
                "INVALID_RETAINED_OBJECTS",
            ].includes(code)
        ))
            throw error;
        console.error(
            JSON.stringify({
                event: "storage_object_collection_frozen",
                code:
                    error instanceof SyntaxError || error instanceof z.ZodError
                        ? "INVALID_RETAINED_OBJECTS"
                        : code,
            }),
        );
        return null;
    }
}

async function readInventories(root: string, installationId: string) {
    const keep = new Set<string>();
    for (const dir of await readdir(root)) {
        const matched = /^pgdata\.before-([1-9]\d*)$/.exec(dir);
        if (!matched) continue;
        await privateDirectory(join(root, dir));
        const generation = Number(matched[1]);
        // Missing, malformed or mismatched inventories fail closed: an unknown
        // old cluster is not evidence that an object can be destroyed.
        const saved = inventory.parse(
            JSON.parse(await readPrivate(file(root, generation))),
        );
        if (
            saved.generation !== generation ||
            saved.installationId !== installationId ||
            saved.checksum !==
                sha256(
                    JSON.stringify({
                        installationId,
                        generation,
                        objects: saved.objects,
                    }),
                )
        )
            throw failure("INVALID_RETAINED_OBJECTS");
        for (const key of saved.objects) keep.add(key);
    }
    return keep;
}

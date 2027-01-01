import { randomUUID } from "node:crypto";
import { removeStage } from "./layout.ts";
import { mkdir, lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
    errorCode,
    readPrivate,
    writePrivate,
    syncDirectory,
} from "./storage.ts";

const prefix = ".restore-";
export function stageDirectory(root: string, stage: string) {
    return join(root, prefix + z.uuid().parse(stage));
}
export function stagedData(root: string, stage: string) {
    return join(stageDirectory(root, stage), "pgdata");
}
export async function reserveStage(root: string, id: string) {
    const stage = randomUUID();
    const dir = stageDirectory(root, stage);
    await mkdir(dir, { mode: 0o700 });
    await writePrivate(join(dir, "owner"), id + ":" + stage);
    await syncDirectory(dir);
    await syncDirectory(root);
    return stage;
}

// Caller owns the root lock. Refuse to treat an arbitrary matching directory
// (or a cluster still stopping after the host exited) as a disposable stage.
export async function discardStage(root: string, id: string, stage: string) {
    const dir = stageDirectory(root, stage);
    const stat = await lstat(dir);
    if (
        !stat.isDirectory() ||
        stat.uid !== process.getuid?.() ||
        stat.mode & 0o077
    )
        return;
    try {
        if ((await readPrivate(join(dir, "owner"))) !== id + ":" + stage)
            return;
    } catch (error) {
        if (errorCode(error) === "ENOENT") return;
        throw error;
    }
    try {
        const data = await readPrivate(join(dir, "pgdata", "postmaster.pid"));
        const pid = Number(data.split("\n", 1)[0]);
        if (!Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff) return;
        // Signal zero only tests existence. Even a reused or inaccessible PID
        // wins over cleanup; never send a stop signal based on a pidfile.
        try {
            process.kill(pid, 0);
            return;
        } catch (error) {
            if (errorCode(error) !== "ESRCH") return;
        }
    } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error;
    }
    await removeStage(dir);
}
export async function reclaimStages(root: string, id: string) {
    // Only called after a durable switch intent has been resolved.
    for (const parent of [root, join(root, "backups")]) {
        for (const name of await readdir(parent)) {
            if (!name.startsWith(prefix)) continue;
            const stage = z.uuid().safeParse(name.slice(prefix.length));
            if (stage.success) await discardStage(parent, id, stage.data);
        }
    }
}

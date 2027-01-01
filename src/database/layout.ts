import { lstat, readFile, readdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { failure } from "./storage.ts";

// No switch or permission change may cross a mount boundary. Linux bind
// mounts (including file mounts) can share st_dev with their parent. Read
// the namespace once per pass, not once per relation in the PG cluster.
export async function requireLayout(root: string, paths: string[]) {
    const { dev } = await lstat(root);
    for (const path of paths)
        if ((await lstat(path)).dev !== dev)
            throw failure("UNSUPPORTED_STORAGE_LAYOUT");
    if (process.platform === "linux") {
        const mounts = await readFile("/proc/self/mountinfo", "utf8");
        for (const line of mounts.trimEnd().split("\n")) {
            const name = line
                .split(" ", 5)[4]
                ?.replace(/\\([0-7]{3})/g, (_, octal) =>
                    String.fromCharCode(parseInt(octal, 8)),
                );
            if (
                !name ||
                paths.some(
                    (path) => name === path || name.startsWith(path + "/"),
                )
            )
                throw failure("UNSUPPORTED_STORAGE_LAYOUT");
        }
    }
    return dev;
}

async function checkDirectories(root: string, dev: number) {
    for (const item of await readdir(root, { withFileTypes: true })) {
        if (!item.isDirectory()) continue;
        const path = join(root, item.name);
        if ((await lstat(path)).dev !== dev)
            throw failure("UNSUPPORTED_STORAGE_LAYOUT");
        await checkDirectories(path, dev);
    }
}

// FileHandle-backed mount uploads use /proc/self/fd paths. Compare the
// physical mount names, but delete via the original anchored path only.
export async function removeStage(path: string) {
    const parent = await realpath(dirname(path));
    const dir = join(parent, basename(path));
    if (!(await lstat(path)).isDirectory())
        throw failure("UNSUPPORTED_STORAGE_ENTRY");
    const dev = await requireLayout(parent, [dir]);
    if (process.platform !== "linux") await checkDirectories(path, dev);
    await rm(path, { recursive: true });
}

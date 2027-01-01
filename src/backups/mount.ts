import { removeStage } from "../database/layout.ts";
import { constants, type BigIntStats } from "node:fs";
import {
    lstat,
    mkdir,
    open,
    realpath,
    rename,
    rm,
    type FileHandle,
} from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { z } from "zod";
import {
    errorCode,
    failure,
    readPrivate,
    syncDirectory,
    writePrivate,
} from "../database/storage.ts";
import type { ArchiveFile, ArchiveStore, MountTarget } from "./target-spec.ts";
import { verifyStream } from "./transfers.ts";

const marker = ".siddhi-backup-volume";
const noFollow = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const stats = { bigint: true } as const;

function requireSafe(condition: boolean) {
    if (!condition) throw failure("BACKUP_TARGET_UNAVAILABLE");
}

function same(a: BigIntStats, b: BigIntStats) {
    return a.dev === b.dev && a.ino === b.ino;
}

function check(info: BigIntStats, dev: bigint, directory: boolean) {
    requireSafe(
        info.dev === dev &&
            info.uid === BigInt(process.getuid!()) &&
            (info.mode & 0o077n) === 0n &&
            (directory
                ? info.isDirectory()
                : info.isFile() && info.nlink === 1n),
    );
}

// Resolve one component at a time. On Linux use the open directory, not
// a second lookup through potentially replaced ancestors, for child I/O.
function anchored(handle: FileHandle, path: string) {
    return process.platform === "linux" ? `/proc/self/fd/${handle.fd}` : path;
}

async function existing(path: string, dev: bigint, directory: boolean) {
    const before = await lstat(path, stats);
    check(before, dev, directory);
    const file = await open(
        path,
        noFollow | (directory ? constants.O_DIRECTORY : 0),
    );
    try {
        const info = await file.stat(stats);
        check(info, dev, directory);
        requireSafe(same(before, info));
        return file;
    } catch (error) {
        await file.close();
        throw error;
    }
}

async function volume(
    directory: string,
    volumeId: string,
    dataRoot: string,
    expected?: BigIntStats,
) {
    try {
        requireSafe(
            resolve(directory) === directory &&
                (await realpath(directory)) === directory,
        );
        const local = await realpath(dataRoot);
        requireSafe(
            directory !== sep &&
                local !== sep &&
                !directory.startsWith(local + sep) &&
                !local.startsWith(directory + sep),
        );
        const data = await lstat(local, stats);
        const root = await lstat(directory, stats);
        requireSafe(
            data.isDirectory() &&
                root.dev !== data.dev &&
                (!expected || same(root, expected)),
        );
        const dir = await existing(directory, root.dev, true);
        try {
            requireSafe(same(root, await dir.stat(stats)));
            await using id = await existing(
                join(anchored(dir, directory), marker),
                root.dev,
                false,
            );
            const length = Number((await id.stat(stats)).size);
            requireSafe(
                length === volumeId.length || length === volumeId.length + 1,
            );
            const buffer = Buffer.alloc(length);
            requireSafe((await id.read(buffer)).bytesRead === length);
            const value = buffer.toString("utf8");
            requireSafe(value === volumeId || value === volumeId + "\n");
            return dir;
        } catch (error) {
            await dir.close();
            throw error;
        }
    } catch {
        throw failure("BACKUP_TARGET_UNAVAILABLE");
    }
}

function object(name: string) {
    if (["data.dump", "manifest.json", "seal.json"].includes(name))
        return false;
    requireSafe(/^objects\/[a-f0-9]{64}$/.test(name));
    return true;
}

async function copy(path: string, file: ArchiveFile, dev: bigint) {
    await using input = await open(file.path, noFollow);
    const source = await input.stat(stats);
    if (!source.isFile() || source.size !== BigInt(file.bytes))
        throw failure("BACKUP_UPLOAD_FAILED");
    await using output = await open(path, "wx+", 0o600);
    check(await output.stat(stats), dev, false);
    await output.writeFile(input.createReadStream({ autoClose: false }));
    await output.sync();
    await verifyStream(
        output.createReadStream({ start: 0, autoClose: false }),
        file,
    );
}

async function absent(path: string) {
    try {
        await lstat(path);
    } catch (error) {
        if (errorCode(error) === "ENOENT") return;
        throw error;
    }
    throw failure("BACKUP_UPLOAD_FAILED");
}

function download(file: FileHandle) {
    const input = file.createReadStream();
    async function* chunks() {
        try {
            yield* input;
        } catch {
            throw failure("BACKUP_DOWNLOAD_FAILED");
        }
    }
    return Readable.from(chunks(), { objectMode: false }).once("close", () =>
        input.destroy(),
    );
}

// A crash may leave a large unsealed tree. The local, exclusively owned
// installation remembers its exact random name. Never sweep other clients'
// directories based on a prefix supplied by an external volume.
async function recoverPending(
    marker: string,
    base: string,
    installationId: string,
    dev: bigint,
) {
    let saved: string;
    try {
        saved = await readPrivate(marker);
    } catch (error) {
        if (errorCode(error) === "ENOENT") return;
        throw error;
    }
    const [owner, nonce] = saved.split(":");
    requireSafe(
        owner === installationId &&
            z.uuidv4().safeParse(nonce).success &&
            saved === owner + ":" + nonce,
    );
    const path = join(base, ".partial-" + nonce);
    try {
        await using previous = await existing(path, dev, true);
        requireSafe(same(await previous.stat(stats), await lstat(path, stats)));
        await removeStage(path);
    } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error;
    }
    await rm(marker);
}

export async function mountStore(
    { directory, volumeId }: MountTarget,
    installationId: string,
    backupId: string,
    dataRoot: string,
): Promise<ArchiveStore> {
    await using first = await volume(directory, volumeId, dataRoot);
    const identity = await first.stat(stats);
    const { dev } = identity;
    const current = () => volume(directory, volumeId, dataRoot, identity);
    return {
        async publish(files) {
            await using root = await current();
            const parent = join(anchored(root, directory), installationId);
            try {
                if (
                    files.at(-1)?.name !== "seal.json" ||
                    files[0].name !== "data.dump" ||
                    files.at(-2)?.name !== "manifest.json"
                )
                    throw failure("BACKUP_UPLOAD_FAILED");
                try {
                    await mkdir(parent, { mode: 0o700 });
                } catch (error) {
                    if (errorCode(error) !== "EEXIST") throw error;
                }
                await using installation = await existing(parent, dev, true);
                await root.sync();
                const base = anchored(installation, parent);
                const final = join(base, backupId);
                await absent(final);
                const pending = join(dataRoot, ".mount-" + volumeId);
                await recoverPending(pending, base, installationId, dev);
                const nonce = crypto.randomUUID();
                const staging = join(base, ".partial-" + nonce);
                await writePrivate(pending, installationId + ":" + nonce);
                await syncDirectory(dataRoot);
                await mkdir(staging, { mode: 0o700 });
                await using stage = await existing(staging, dev, true);
                const created = await stage.stat(stats);
                let published = false;
                try {
                    const path = anchored(stage, staging);
                    const objects = join(path, "objects");
                    await mkdir(objects, { mode: 0o700 });
                    await using blobs = await existing(objects, dev, true);
                    for (const file of files) {
                        const dest = object(file.name)
                            ? join(
                                  anchored(blobs, objects),
                                  file.name.slice("objects/".length),
                              )
                            : join(path, file.name);
                        await copy(dest, file, dev);
                    }
                    await blobs.sync();
                    await stage.sync();
                    await using checked = await current();
                    requireSafe(
                        same(
                            await installation.stat(stats),
                            await lstat(
                                join(
                                    anchored(checked, directory),
                                    installationId,
                                ),
                                stats,
                            ),
                        ),
                    );
                    requireSafe(same(created, await lstat(staging, stats)));
                    // A concurrent successful rename leaves a non-empty directory,
                    // which POSIX rename cannot replace, even after this check.
                    await absent(final);
                    await rename(staging, final);
                    published = true;
                    await installation.sync();
                } finally {
                    if (
                        !published &&
                        same(created, await lstat(staging, stats))
                    )
                        await removeStage(staging);
                    await rm(pending);
                }
            } catch (error) {
                if (errorCode(error) === "BACKUP_TARGET_UNAVAILABLE")
                    throw failure("BACKUP_TARGET_UNAVAILABLE");
                throw failure("BACKUP_UPLOAD_FAILED");
            }
        },
        async open(name) {
            await using root = await current();
            try {
                const parent = join(anchored(root, directory), installationId);
                await using installation = await existing(parent, dev, true);
                const saved = join(anchored(installation, parent), backupId);
                await using archive = await existing(saved, dev, true);
                const path = anchored(archive, saved);
                if (!object(name))
                    return download(
                        await existing(join(path, name), dev, false),
                    );
                const objects = join(path, "objects");
                await using blobs = await existing(objects, dev, true);
                return download(
                    await existing(
                        join(
                            anchored(blobs, objects),
                            name.slice("objects/".length),
                        ),
                        dev,
                        false,
                    ),
                );
            } catch {
                throw failure("BACKUP_DOWNLOAD_FAILED");
            }
        },
    };
}

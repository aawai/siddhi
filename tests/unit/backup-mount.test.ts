import assert from "node:assert/strict";
import {
    chmod,
    link,
    mkdir,
    mkdtemp,
    realpath,
    rename,
    rm,
    stat,
    symlink,
    unlink,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { mountStore } from "../../src/backups/mount.ts";
import type { MountTarget } from "../../src/backups/target-spec.ts";

const unavailable = {
    code: "BACKUP_TARGET_UNAVAILABLE",
    message: "BACKUP_TARGET_UNAVAILABLE",
    cause: undefined,
};

async function fixture(t: TestContext) {
    const root = await mkdtemp(join(await realpath(tmpdir()), "siddhi-mount-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const directory = join(root, "external");
    const marker = join(directory, ".siddhi-backup-volume");
    const target: MountTarget = {
        type: "mount",
        volumeId: crypto.randomUUID(),
        directory,
        signingKey: "0".repeat(64),
    };
    const installation = crypto.randomUUID();
    const backup = crypto.randomUUID();
    const mount = (data: string, path = directory) =>
        mountStore({ ...target, directory: path }, installation, backup, data);
    return { root, directory, marker, target, installation, backup, mount };
}

test("外部备份 · 未挂载不得创建目录或落回数据盘", async (t) => {
    const { root, directory, marker, target, mount } = await fixture(t);
    const data = join(root, "data");
    await mkdir(data, { mode: 0o700 });
    await assert.rejects(mount(data), unavailable);
    await assert.rejects(stat(directory), { code: "ENOENT" });
    await mkdir(directory, { mode: 0o700 });
    await writeFile(marker, target.volumeId, { mode: 0o600 });
    await assert.rejects(mount(data), unavailable);
    const alias = join(root, "data-alias");
    await symlink(data, alias);
    await assert.rejects(mount(alias), unavailable);
});

// Only stat an unrelated root. A RAM-backed test root can itself live
// under /dev; the selected data directory cannot contain the fixture.
async function otherVolume(root: string) {
    const { dev } = await stat(root);
    for (const path of [process.cwd(), "/dev"]) {
        if (!root.startsWith(path + "/") && (await stat(path)).dev !== dev)
            return path;
    }
    throw new Error("Expected a directory on a separate device");
}

test("外部备份 · 私有卷标、目录和已打开目标的身份均须持续有效", async (t) => {
    const { root, directory, marker, target, mount } = await fixture(t);
    const dataRoot = await otherVolume(root);
    await mkdir(directory, { mode: 0o700 });
    await assert.rejects(mount(dataRoot), unavailable);
    const id = join(root, "id");
    await writeFile(id, target.volumeId, { mode: 0o600 });
    await symlink(id, marker);
    await assert.rejects(mount(dataRoot), unavailable);
    await unlink(marker);
    await link(id, marker);
    await assert.rejects(mount(dataRoot), unavailable);
    await unlink(id);
    await chmod(marker, 0o644);
    await assert.rejects(mount(dataRoot), unavailable);
    await chmod(marker, 0o600);
    await chmod(directory, 0o755);
    await assert.rejects(mount(dataRoot), unavailable);
    await chmod(directory, 0o700);
    const alias = join(root, "alias");
    await symlink(root, alias);
    await assert.rejects(mount(dataRoot, join(alias, "external")), unavailable);
    await assert.rejects(
        mount(dataRoot, `${directory}/../external`),
        unavailable,
    );
    const store = await mount(dataRoot);
    await writeFile(marker, crypto.randomUUID());
    await assert.rejects(store.open("seal.json"), unavailable);
    await assert.rejects(store.publish([]), unavailable);
    await rename(directory, join(root, "old"));
    await mkdir(directory, { mode: 0o700 });
    await writeFile(marker, target.volumeId + "\n", { mode: 0o600 });
    await assert.rejects(store.open("seal.json"), unavailable);
    await assert.rejects(store.publish([]), unavailable);
});

test("外部备份 · 不沿归档中的软链接、硬链接或越界路径读取主机文件", async (t) => {
    const { root, directory, marker, target, installation, backup, mount } =
        await fixture(t);
    const dataRoot = await otherVolume(root);
    await mkdir(directory, { mode: 0o700 });
    await writeFile(marker, target.volumeId + "\n", { mode: 0o600 });
    const store = await mount(dataRoot);
    const archive = join(directory, installation, backup);
    await mkdir(archive, { mode: 0o700, recursive: true });
    const secret = join(root, "private");
    await writeFile(secret, "sensitive", { mode: 0o600 });
    const dump = join(archive, "data.dump");
    await symlink(secret, dump);
    const denied = {
        code: "BACKUP_DOWNLOAD_FAILED",
        message: "BACKUP_DOWNLOAD_FAILED",
        cause: undefined,
    };
    await assert.rejects(store.open("data.dump"), denied);
    await unlink(dump);
    await link(secret, dump);
    await assert.rejects(store.open("data.dump"), denied);
    await assert.rejects(store.open("../../../private"), denied);
    await symlink(root, join(archive, "objects"));
    const digest = "a".repeat(64);
    await writeFile(join(root, digest), "sensitive", { mode: 0o600 });
    await assert.rejects(store.open(`objects/${digest}`), denied);
});

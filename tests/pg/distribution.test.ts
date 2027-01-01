import assert from "node:assert/strict";
import { constants, existsSync } from "node:fs";
import {
    copyFile,
    cp,
    mkdir,
    mkdtemp,
    readFile,
    rm,
    stat,
    symlink,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { installPg } from "../../scripts/install-pg.ts";
import { pgDistribution } from "../../src/database/distributions.ts";
import { pgRoot, requirePlatform } from "../../src/database/runtime.ts";

const { distribution, manifestName } = pgDistribution(requirePlatform());

async function sandbox(t: TestContext) {
    const source = await mkdtemp(join(tmpdir(), "siddhi-distribution-"));
    t.after(() => rm(source, { recursive: true, force: true }));
    return { source, root: join(source, "pg19") };
}

test("缺少或损坏的许可清单阻止安装，不回退到网络下载", async (t) => {
    const { source, root } = await sandbox(t);
    await assert.rejects(installPg(root, source), { code: "ENOENT" });
    await writeFile(join(source, manifestName), '{"packages":[]}');
    await assert.rejects(installPg(root, source), /许可清单校验失败/);
    assert.equal(existsSync(root), false);
});

test("压缩包损坏时在解压前拒绝安装", async (t) => {
    const { source, root } = await sandbox(t);
    await copyFile(join(pgRoot, manifestName), join(source, manifestName));
    await writeFile(join(source, `${distribution}.tar.gz`), "truncated");
    await assert.rejects(installPg(root, source), /压缩包校验失败/);
    assert.equal(existsSync(root), false);
});

test("已有未知目录即使为空也不替换", async (t) => {
    const { source, root } = await sandbox(t);
    await mkdir(root);
    const original = await stat(root);
    await assert.rejects(installPg(root, source));
    assert.equal((await stat(root)).ino, original.ino);
    const sentinel = join(root, "unrelated");
    await writeFile(sentinel, "keep");
    await assert.rejects(installPg(root, source));
    assert.equal(await readFile(sentinel, "utf8"), "keep");
});

test("重复安装离线复用完整分发，拒绝覆盖缺失或损坏的文件", async (t) => {
    const { source, root } = await sandbox(t);
    await cp(pgRoot, root, {
        recursive: true,
        verbatimSymlinks: true,
        mode: constants.COPYFILE_FICLONE,
    });
    const original = await stat(root);
    const report = await installPg(root, source);
    assert.equal(report.pgMajor, 19);
    assert.equal(report.distribution, distribution);
    assert.equal((await stat(root)).ino, original.ino);
    await assert.rejects(installPg(root, source, 18), { code: "ENOENT" });
    for (const file of ["LICENSE", "COPYRIGHT", "bin/postgres", manifestName]) {
        const target = join(root, file);
        await rm(target);
        await assert.rejects(installPg(root, source), {
            code: "ENOENT",
            path: target,
        });
        await writeFile(target, "corrupted", { mode: 0o755 });
        await assert.rejects(installPg(root, source), /校验失败/);
        assert.equal(await readFile(target, "utf8"), "corrupted");
        await copyFile(join(pgRoot, file), target);
    }
    const extra = join(root, "lib", "unexpected.node");
    await writeFile(extra, "unlisted");
    await assert.rejects(installPg(root, source), /文件校验失败/);
    await rm(extra);
    const library = process.platform === "darwin" ? "libpq.dylib" : "libpq.so";
    const link = join(root, "lib", library);
    await rm(link);
    await symlink(join(pgRoot, "lib", library), link);
    await assert.rejects(installPg(root, source), /文件校验失败/);
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
    copyFile,
    mkdir,
    mkdtemp,
    rm,
    symlink,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { pgDistribution, pgTarget } from "../../src/database/distributions.ts";
import {
    discardStage,
    reserveStage,
    stagedData,
} from "../../src/database/stages.ts";
import { lockRoot } from "../../src/database/storage.ts";

test("仅允许支持的原生目标；Linux 按数字检查 glibc 基线", () => {
    assert.equal(pgTarget("linux", "x64", "2.36"), "x86_64-unknown-linux-gnu");
    assert.equal(
        pgTarget("linux", "arm64", "2.100"),
        "aarch64-unknown-linux-gnu",
    );
    assert.equal(pgTarget("darwin", "arm64"), "aarch64-apple-darwin");
    for (const version of [undefined, "2.9", "2.35", "musl", "2.36x"])
        assert.throws(() => pgTarget("linux", "x64", version), /glibc 2\.36/);
    for (const [platform, arch] of [
        ["linux", "arm"],
        ["darwin", "x64"],
        ["win32", "arm64"],
    ])
        assert.throws(() => pgTarget(platform, arch, "2.36"), /仅支持/);
});

test("三个目标与两个版本的压缩包、许可清单不得混用", () => {
    const digests = new Set<string>();
    for (const target of [
        pgTarget("linux", "x64", "2.36"),
        pgTarget("linux", "arm64", "2.36"),
        pgTarget("darwin", "arm64"),
    ]) {
        for (const major of [18, 19] as const) {
            const release = pgDistribution(target, major);
            const version = major === 18 ? "18.7.0" : "19.0.0";
            assert.equal(
                release.manifestName,
                `postgresql-${version}-${target}.tar.gz.spdx.json`,
            );
            for (const digest of [release.archiveHash, release.manifestHash]) {
                assert.match(digest, /^[a-f0-9]{64}$/);
                assert.equal(digests.has(digest), false);
                digests.add(digest);
            }
        }
    }
});

test("显式更新识别构建配置和离线查询变更，不受查询缓存影响", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "siddhi-source-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const modulePath = join(root, "src/build.ts");
    for (const dir of ["src", "web", ".reylo/queries", "reylo/.cache/queries"])
        await mkdir(join(root, dir), { recursive: true });
    await writeFile(join(root, "package.json"), '{"type":"module"}');
    await copyFile(new URL("../../src/build.ts", import.meta.url), modulePath);
    const { buildIdentity }: typeof import("../../src/build.ts") = await import(
        pathToFileURL(modulePath).href
    );
    for (const name of [
        "web/vite.config.ts",
        ".reylo.yaml",
        ".reylo/queries/ab-cd.json",
    ]) {
        const path = join(root, name);
        await writeFile(path, "1");
        const before = await buildIdentity(true);
        await writeFile(path, "2");
        assert.notEqual(
            (await buildIdentity(true)).sha256,
            before.sha256,
            name,
        );
    }
    const beforeCache = await buildIdentity(true);
    await writeFile(join(root, "reylo/.cache/queries/ab-cd.json"), "3");
    assert.deepEqual(await buildIdentity(true), beforeCache);
});

test("同一根目录的别名不能重复持锁，释放后可重新打开", async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), "siddhi-lock-"));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const root = join(tmp, "data");
    await symlink(tmp, join(tmp, "alias"));
    const lock = await lockRoot(root, true);
    try {
        await assert.rejects(lockRoot(join(tmp, "alias", "data"), false), {
            code: "ALREADY_RUNNING",
        });
    } finally {
        await lock.release();
    }
    await (await lockRoot(root, false)).release();
});

test("恢复清理保留存活 PID、无法判定的 PID 和其他安装的目录", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "siddhi-stages-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const id = randomUUID();
    const stage = await reserveStage(root, id);
    const data = stagedData(root, stage);
    await mkdir(data, { mode: 0o700 });
    const file = join(data, "postmaster.pid");
    for (const pid of [process.pid, -1, 0, 2 ** 32, "invalid"]) {
        await writeFile(file, `${pid}\n`, { mode: 0o600 });
        await discardStage(root, id, stage);
        assert.equal(existsSync(file), true);
    }
    await rm(file);
    await discardStage(root, randomUUID(), stage);
    assert.equal(existsSync(data), true);
    await discardStage(root, id, stage);
    assert.equal(existsSync(data), false);
});

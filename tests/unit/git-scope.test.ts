import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
    link,
    mkdir,
    mkdtemp,
    readdir,
    rename,
    rm,
    symlink,
    writeFile,
} from "node:fs/promises";
import { inspectRevision, withGitWorkspace } from "../../src/git/repository.ts";
import { softwareFixture } from "../support/git.ts";
import { fingerprint } from "../../src/write.ts";

const id = () => crypto.randomUUID();
test("Git 沙箱 · 仅显式材料可见，真实索引捕获新增删除，拒绝链接和只读改动", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "siddhi-workspace-"));
    const old = process.env.SIDDHI_GIT_REPOSITORIES;
    t.after(async () => {
        if (old === undefined) delete process.env.SIDDHI_GIT_REPOSITORIES;
        else process.env.SIDDHI_GIT_REPOSITORIES = old;
        await rm(root, { recursive: true, force: true });
    });
    const { remote, baseline } = await softwareFixture(root);
    process.env.SIDDHI_GIT_REPOSITORIES = JSON.stringify([remote]);
    const paths = { allow: ["src/"], deny: ["src/private/"] };
    const base = { repository: remote, ref: "main", baseline, paths };
    const checkout = {
        ...base,
        id: id(),
        actorId: id(),
        revision: 1,
        createdAt: new Date().toISOString(),
        github: false,
        digest: fingerprint(base),
    };
    const before = "src/save.ts";
    const after = "src/另存.ts";
    const extra = "test/recovery.ts";
    const result = await withGitWorkspace(checkout, paths, [], async (dir) => {
        assert.deepEqual(await readdir(dir), ["src"]);
        await rename(join(dir, before), join(dir, after));
    });
    assert.deepEqual(result.files, [
        { status: "D", path: before },
        { status: "A", path: after },
    ]);
    const verified = await inspectRevision(
        checkout,
        {
            operationId: id(),
            revision: 1,
            baseline,
            checkoutId: checkout.id,
            patch: result.patch,
        },
        paths,
    );
    assert.deepEqual(verified, result);
    const expanded = await withGitWorkspace(
        checkout,
        paths,
        [],
        async (dir) => {
            await rm(join(dir, before));
            await mkdir(join(dir, before));
            await writeFile(join(dir, before, "index.ts"), "export {};\n");
        },
    );
    assert.deepEqual(expanded.files, [
        { status: "D", path: before },
        { status: "A", path: before + "/index.ts" },
    ]);
    const wide = { allow: ["src", "src/"], deny: [] };
    const collapsed = await withGitWorkspace(
        { ...checkout, paths: wide },
        wide,
        [],
        async (dir) => {
            await rm(join(dir, "src"), { recursive: true });
            await writeFile(join(dir, "src"), "replacement\n");
        },
    );
    assert.deepEqual(collapsed.files, [
        { status: "A", path: "src" },
        { status: "D", path: before },
    ]);
    for (const [patch, scope] of [
        [expanded, paths],
        [collapsed, wide],
    ] as const) {
        const applied = await inspectRevision(
            { ...checkout, paths: scope },
            {
                operationId: id(),
                revision: 1,
                baseline,
                checkoutId: checkout.id,
                patch: patch.patch,
            },
            scope,
        );
        assert.deepEqual(applied, patch);
    }
    const marker = join(root, "marker");
    await writeFile(marker, "not a material");
    for (const edit of [
        (dir: string) => symlink(marker, join(dir, after)),
        (dir: string) => symlink(root, join(dir, "src/new")),
        (dir: string) => link(marker, join(dir, after)),
        (dir: string) => writeFile(join(dir, ".git"), "gitdir: elsewhere"),
        (dir: string) => rm(join(dir, extra)),
        (dir: string) => writeFile(join(dir, "test/new"), "hidden"),
    ]) {
        await assert.rejects(
            withGitWorkspace(checkout, paths, [extra], async (dir) => {
                assert.deepEqual(await readdir(join(dir, "test")), [
                    "recovery.ts",
                ]);
                await writeFile(join(dir, before), "permitted edit");
                await edit(dir);
            }),
            { status: 422 },
        );
    }
    await assert.rejects(
        withGitWorkspace(
            checkout,
            { ...paths, deny: ["test/"] },
            [extra],
            async () => {
                assert.fail("explicit deny overrides supplemental files");
            },
        ),
        { status: 422 },
    );
});

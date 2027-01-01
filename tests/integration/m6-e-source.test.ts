import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Receipt } from "../../shared/items.ts";
import { database } from "../support/database.ts";
import { softwareFixture } from "../support/git.ts";
import { rejected, threePeople } from "../support/identity.ts";

test("S05/S07 · 固定提交只读核定文本，不跟随推进、链接、子模块或路径表达式", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "siddhi-source-"));
    const old = process.env.SIDDHI_GIT_REPOSITORIES;
    t.after(async () => {
        if (old === undefined) delete process.env.SIDDHI_GIT_REPOSITORIES;
        else process.env.SIDDHI_GIT_REPOSITORIES = old;
        await rm(root, { recursive: true, force: true });
    });
    const { source, remote, baseline: first } = await softwareFixture(root);
    const git = (...args: string[]) =>
        execFileSync(
            "git",
            [
                "-c",
                "user.name=QA",
                "-c",
                "user.email=qa@example.invalid",
                ...args,
            ],
            {
                cwd: source,
                encoding: "utf8",
                env: {
                    PATH: process.env.PATH,
                    HOME: root,
                    GIT_CONFIG_NOSYSTEM: "1",
                    GIT_CONFIG_GLOBAL: "/dev/null",
                },
            },
        ).trim();
    const file = (name: string, data: string | Buffer) =>
        writeFile(join(source, "src", name), data);
    await file("save.ts", "原始内容\n");
    await file("secret", "越界");
    await file("binary", Buffer.from([0, 1, 2]));
    await file("bad", Buffer.from([255]));
    await file("large", "a".repeat(524289));
    await symlink("secret", join(source, "src", "link"));
    git("add", "src");
    // More than 2 MiB of recursive ls-tree metadata, but every unrelated
    // entry shares one existing blob and requires no working tree files.
    const blob = git("rev-parse", ":src/secret");
    const longName = "z".repeat(220);
    execFileSync("git", ["update-index", "--index-info"], {
        cwd: source,
        env: {
            PATH: process.env.PATH,
            HOME: root,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
        },
        input: Array.from(
            { length: 7500 },
            (_, i) =>
                `100644 ${blob}\toutside/${longName}${i}\n100644 ${blob}\tsrc/generated/${longName}${i}\n`,
        ).join(""),
    });
    git("update-index", "--add", "--cacheinfo", `160000,${first},src/sub`);
    git("commit", "-qm", "bound");
    git("push", "-q", remote, "main");
    const baseline = git("rev-parse", "HEAD");
    process.env.SIDDHI_GIT_REPOSITORIES = JSON.stringify([remote]);
    const db = await database(t);
    const { a, b, c, scope, executorId, projectId } = await threePeople(t, db);
    const { id, revision } = await a.write<Receipt>("/items", {
        ...scope,
        operationId: crypto.randomUUID(),
        title: "查验授权代码",
    });
    const rootPath = `/items/${id}/git/checkouts`;
    const checkout = await a.write(rootPath, {
        operationId: crypto.randomUUID(),
        revision,
        repository: remote,
        ref: "main",
        paths: { allow: ["src/"], deny: ["src/secret", "src/generated/"] },
    });
    const prefix = rootPath + "/" + checkout.id;
    const tree = prefix + "/source";
    await file("save.ts", "推进后");
    git("commit", "-qam", "advance");
    git("push", "-q", remote, "main");
    assert.deepEqual(await b.read(tree), { baseline, files: ["src/save.ts"] });
    const read = tree + "?path=src%2Fsave.ts";
    assert.deepEqual(await b.read(read), {
        baseline,
        path: "src/save.ts",
        text: "原始内容\n",
    });
    for (const path of [
        "src/link",
        "src/sub",
        "src/binary",
        "src/bad",
        "src/large",
        "src/secret",
        "src/generated/" + longName + "0",
        "src/missing",
        "src/../src/secret",
        "src/*",
        ":(glob)src/*",
        "/src/save.ts",
    ])
        await rejected(
            await a.send(tree + "?path=" + encodeURIComponent(path)),
            404,
            "NOT_FOUND",
        );
    await rejected(await c.send(tree), 404, "NOT_FOUND");
    const plan = {
        operationId: crypto.randomUUID(),
        revision,
        baseline,
        branch: "topic/check",
    };
    await rejected(await b.post(prefix + "/branches", plan), 404, "NOT_FOUND");
    assert.equal((await a.post(prefix + "/branches", plan)).status, 422);
    await db.pool.query(
        "delete from project_members where project_id=$1 and user_id=$2",
        [projectId, executorId],
    );
    await rejected(await b.send(read), 404, "NOT_FOUND");
    delete process.env.SIDDHI_GIT_REPOSITORIES;
    assert.equal((await a.send(read)).status, 422);
});

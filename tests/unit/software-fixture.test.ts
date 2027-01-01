import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { softwareFixture } from "../support/git.ts";

test("S07 regression: baseline fails each criterion, manual repair preserves drafts without leaking on revocation", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "software-ac-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { source, remote, baseline } = await softwareFixture(root, true);
    const env = {
        PATH: process.env.PATH,
        HOME: root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
    };
    const git = (...args: string[]) =>
        spawnSync("git", args, { env, cwd: source, encoding: "utf8" });
    assert.equal(
        git("ls-remote", remote, "refs/heads/main").stdout.trim(),
        baseline + "\trefs/heads/main",
    );
    const verify = () =>
        spawnSync(
            process.execPath,
            ["--test", "--test-reporter=tap", "test/recovery.ts"],
            { env, cwd: source, encoding: "utf8" },
        );
    const broken = verify();
    assert.equal(broken.status, 1, broken.stderr);
    for (const id of [1, 2, 3])
        assert.match(broken.stdout, new RegExp("not ok \\d+ - AC" + id + ":"));
    assert.equal(git("switch", "-q", "repair").status, 0);
    const repaired = verify();
    assert.equal(repaired.status, 0, repaired.stdout);
    assert.match(repaired.stdout, /# pass 5\b/);
    const fresh = await softwareFixture(root);
    assert.equal(fresh.baseline, baseline);
    assert.equal(
        git("ls-remote", "--heads", fresh.remote).stdout.trim(),
        baseline + "\trefs/heads/main",
    );
});

import assert from "node:assert/strict";
import test from "node:test";
import {
    gitRequest,
    mergeRequest,
    refName,
    type GitFile,
} from "../../shared/git.ts";
import { checkPullUrl, githubSlug } from "../../src/git/github.ts";
import {
    checkFiles,
    repositories,
    requireRemote,
} from "../../src/git/repository.ts";
import { Rejection } from "../../src/write.ts";

test("Git · 手工 GitHub 链接不证明 PR 指向候选，只有同步可记录同 SHA 的 head", () => {
    const link = {
        revisionId: crypto.randomUUID(),
        commit: "a".repeat(40),
        kind: "github",
        url: "https://github.com/team/save/pull/7",
    };
    const input = { operationId: crypto.randomUUID(), ...link };
    assert.equal(
        mergeRequest.safeParse({ ...input, source: "github" }).success,
        false,
    );
    assert.equal(
        mergeRequest.safeParse({ ...input, headSha: link.commit }).success,
        false,
    );
    const event = {
        ...link,
        id: crypto.randomUUID(),
        actorId: crypto.randomUUID(),
        createdAt: "2026-12-01T00:00:00Z",
    };
    const manual = { ...event, source: "manual", headSha: null };
    assert.equal(gitRequest.parse(manual).headSha, null);
    assert.equal(
        gitRequest.safeParse({ ...manual, headSha: link.commit }).success,
        false,
    );
    const synced = { ...event, source: "github", headSha: link.commit };
    assert.equal(gitRequest.parse(synced).headSha, link.commit);
    assert.equal(
        gitRequest.safeParse({ ...synced, headSha: "b".repeat(40) }).success,
        false,
    );
    assert.equal(
        gitRequest.safeParse({ ...synced, kind: "external" }).success,
        false,
    );
});

test("Git · 引用必须是字面名称，外部链接不能携带凭据或查询", () => {
    for (const name of [
        "main",
        "v1.0",
        "refs/heads/repair/save",
        "refs/tags/release-1",
    ])
        assert.equal(refName.parse(name), name);
    for (const name of [
        "--upload-pack=cmd",
        "-c",
        "refs/../main",
        "a/.hidden",
        "refs/heads/x.lock/y",
        "HEAD~1",
        "src:dst",
        "a//b",
        "/foo",
        "foo.",
        "refs/tags/",
        "a\nb",
    ])
        assert.equal(refName.safeParse(name).success, false);
    const request = {
        operationId: crypto.randomUUID(),
        revisionId: crypto.randomUUID(),
        commit: "a".repeat(40),
        kind: "external",
    };
    for (const url of [
        "http://git.example/p/1",
        "https://git.example/p/1?key=secret",
        "https://git.example/#x",
        "https://user@host/p/1",
        "https://host\\@evil.example/p/1",
    ])
        assert.equal(
            mergeRequest.safeParse({ ...request, url }).success,
            false,
        );
});

test("Git · 仓库逐个精确允许，GitHub PR 不能跨仓库或指向仿冒域", (t) => {
    const previous = process.env.SIDDHI_GIT_REPOSITORIES;
    t.after(() => {
        if (previous === undefined) delete process.env.SIDDHI_GIT_REPOSITORIES;
        else process.env.SIDDHI_GIT_REPOSITORIES = previous;
    });
    const repo = "https://github.com/team/save.git";
    process.env.SIDDHI_GIT_REPOSITORIES = JSON.stringify([repo]);
    assert.deepEqual(repositories(), [repo]);
    assert.equal(githubSlug(repo), "team/save");
    for (const invalid of [
        repo + "/",
        repo + "-other",
        "https://github.com/team/save",
        "https://github.com.evil/team/save.git",
        "file:///tmp/other",
        "ext::git",
        "/tmp/other",
    ])
        assert.throws(() => requireRemote(invalid), Rejection);
    for (const url of [
        "https://github.com/team/other/pull/1",
        "https://github.com/team/save/issues/1",
        "https://github.com.evil/team/save/pull/1",
    ])
        assert.throws(() => checkPullUrl(repo, url), Rejection);
    for (const value of [
        "https://user@github.com/team/save",
        "https://github.com/team/../x",
        "https://host/path?secret",
        "ssh://host/path",
        "../tmp",
        "git@host:repo",
    ]) {
        process.env.SIDDHI_GIT_REPOSITORIES = JSON.stringify([value]);
        assert.deepEqual(repositories(), []);
    }
});

test("Git · 文件和目录是字面规则，禁止优先，所有修改必须同时满足", () => {
    const paths = {
        allow: ["src/", "README"],
        deny: ["src/private/", "src/keys"],
    };
    const safe: GitFile = { path: "src/保存.ts", status: "M" };
    checkFiles([safe, { status: "A", path: "README" }], paths);
    assert.throws(() => checkFiles([safe], { allow: [], deny: [] }), Rejection);
    for (const path of [
        "src/../x",
        "src/.git/config",
        "src/keys",
        "src/private/key",
        "src2/x",
        "README/extra",
        "src/x\ny",
        "src\\x",
        "/src/x",
    ]) {
        for (const status of ["D", "A", "M"] as const)
            assert.throws(
                () => checkFiles([safe, { path, status }], paths),
                Rejection,
            );
    }
});

import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gitPush, gitRequest } from "../../shared/git.ts";
import { verifyPull } from "../../src/hosted/publication/forge.ts";
import { publishableRef, writable } from "../../src/hosted/publish.ts";
import { Rejection } from "../../src/write.ts";

test("发布 · 只允许同时列入读写清单的 HTTPS 仓库和属主私有普通文件", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "siddhi-publication-"));
    const old = {
        SIDDHI_GIT_REPOSITORIES: process.env.SIDDHI_GIT_REPOSITORIES,
        SIDDHI_GIT_PUBLICATIONS: process.env.SIDDHI_GIT_PUBLICATIONS,
    };
    t.after(async () => {
        for (const [key, value] of Object.entries(old)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        await rm(dir, { recursive: true, force: true });
    });
    const tokenFile = join(dir, "value");
    await writeFile(tokenFile, "x", { mode: 0o600 });
    const repository = "https://forge.example:8443/team/save.git";
    const entry = { repository, username: "operator", tokenFile };
    const grant = { ...entry, immutableCandidates: true };
    process.env.SIDDHI_GIT_REPOSITORIES = JSON.stringify([
        repository,
        dir,
        repository.slice(0, -4),
    ]);
    for (const immutableCandidates of [undefined, false, "true"]) {
        process.env.SIDDHI_GIT_PUBLICATIONS = JSON.stringify([
            { ...entry, immutableCandidates },
        ]);
        assert.equal(writable(repository), false);
    }
    process.env.SIDDHI_GIT_PUBLICATIONS = JSON.stringify([
        grant,
        { ...grant, repository: dir },
    ]);
    assert.equal(writable(repository), true);
    assert.equal(writable(dir), false);
    assert.equal(writable(repository.slice(0, -4)), false);
    await chmod(tokenFile, 0o640);
    assert.equal(writable(repository), false);
    await chmod(tokenFile, 0o600);
    const link = join(dir, "link");
    await symlink(tokenFile, link);
    process.env.SIDDHI_GIT_PUBLICATIONS = JSON.stringify([
        { ...grant, tokenFile: link },
    ]);
    assert.equal(writable(repository), false);
    process.env.SIDDHI_GIT_PUBLICATIONS = JSON.stringify([grant, grant]);
    assert.equal(writable(repository), false);
    process.env.SIDDHI_GIT_PUBLICATIONS = JSON.stringify([grant]);
    process.env.SIDDHI_GIT_REPOSITORIES = "[]";
    assert.equal(writable(repository), false);
});

test("发布 · 仅分支可作为拉取请求目标", () => {
    for (const ref of [
        "refs/heads/main",
        "refs/heads/release/1.0",
        "refs/heads/feature/work",
    ])
        assert.equal(publishableRef(ref), true);
    for (const ref of [
        "refs/tags/v1",
        "refs/remotes/origin/main",
        "v1",
        "refs/heads/",
        "refs/heads/-invalid",
        "a".repeat(40),
        "0".repeat(64),
    ])
        assert.equal(publishableRef(ref), false);
});

test("发布 · 对照请求两端的仓库、分支和提交，链接仅接受同仓库规范地址", () => {
    const slug = "team/save";
    const expected = {
        ref: `siddhi/${crypto.randomUUID()}`,
        base: "main",
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
        title: "修订保存逻辑",
    };
    for (const github of [false, true]) {
        const origin = github
            ? "https://github.com"
            : "https://forge.example:8443";
        const target = { origin, github, slug };
        const url = `${origin}/${slug}/${github ? "pull" : "pulls"}/12`;
        const repo = { full_name: slug };
        const receipt = {
            number: 12,
            html_url: url,
            title: expected.title,
            state: "open",
            head: { ref: expected.ref, sha: expected.headSha, repo },
            base: { ref: expected.base, sha: expected.baseSha, repo },
        };
        assert.equal(verifyPull(target, expected, receipt), url);
        const canonical = { full_name: "Team/Save" };
        const normalized = {
            ...receipt,
            html_url: url.replace(slug, canonical.full_name),
            head: { ...receipt.head, repo: canonical },
            base: { ...receipt.base, repo: canonical },
        };
        if (github)
            assert.equal(
                verifyPull(target, expected, normalized),
                normalized.html_url,
            );
        else
            assert.throws(
                () => verifyPull(target, expected, normalized),
                Rejection,
            );
        for (const changed of [
            { number: 13 },
            { state: "closed" },
            { title: "其他" },
            { html_url: url + "?redirect=x" },
            { html_url: url.replace("/pull", "/Pull") },
            { html_url: url.replace(slug, "team/fork") },
            { html_url: url.replace(origin, "https://elsewhere.example") },
        ])
            assert.throws(
                () => verifyPull(target, expected, { ...receipt, ...changed }),
                Rejection,
            );
        for (const side of ["head", "base"] as const) {
            for (const changed of [
                { ref: "other" },
                { ref: receipt[side].ref.toUpperCase() },
                { sha: "c".repeat(40) },
                { repo: { full_name: "other/save" } },
            ])
                assert.throws(
                    () =>
                        verifyPull(target, expected, {
                            ...receipt,
                            [side]: { ...receipt[side], ...changed },
                        }),
                    Rejection,
                );
        }
    }
});

test("发布 · 分支推送与 PR 回执不可互换或替换候选提交", () => {
    const runId = crypto.randomUUID();
    const push = {
        id: crypto.randomUUID(),
        actorId: crypto.randomUUID(),
        createdAt: new Date().toISOString(),
        revisionId: crypto.randomUUID(),
        source: "hosted",
        approvalId: crypto.randomUUID(),
        runId,
        action: "push",
        ref: `siddhi/${runId}`,
        base: "main",
        baseSha: "b".repeat(40),
        headSha: "a".repeat(40),
        commit: "a".repeat(40),
    };
    const pull = {
        ...push,
        action: "pull_request",
        kind: "external",
        title: "修订",
        url: "https://forge.example/team/save/pulls/1",
    };
    assert.equal(gitPush.parse(push).headSha, push.commit);
    assert.equal(gitRequest.parse(pull).headSha, push.commit);
    assert.equal(gitPush.safeParse(pull).success, false);
    assert.equal(gitRequest.safeParse(push).success, false);
    assert.equal(
        gitPush.safeParse({ ...push, headSha: push.baseSha }).success,
        false,
    );
    assert.equal(
        gitRequest.safeParse({ ...pull, headSha: push.baseSha }).success,
        false,
    );
});

import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { commitSha } from "../../shared/git-reference.ts";
import {
    type GitCheckout,
    type GitFile,
    type GitPaths,
    type SourceRevision,
} from "../../shared/git.ts";
import { pathRule } from "../../shared/execution.ts";
import { invalid, Rejection, sha256 } from "../write.ts";

const execute = promisify(execFile);
const upstream = z
    .string()
    .min(1)
    .max(2048)
    .refine((value) => {
        if (/[\\\p{Cc}]/u.test(value)) return false;
        if (isAbsolute(value))
            return value === normalize(value) && !value.endsWith("/");
        const url = URL.parse(value);
        return (
            url?.href === value &&
            /^https:\/\/[a-z0-9.-]+(?::\d+)?\/(?:[\w.-]+\/)*[\w.-]+$/.test(
                value,
            )
        );
    });
const configuration = z.array(upstream);
export function repositories(): string[] {
    const raw = process.env.SIDDHI_GIT_REPOSITORIES;
    if (!raw) return [];
    let entries: unknown;
    try {
        entries = JSON.parse(raw);
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return [];
    }
    const result = configuration.safeParse(entries);
    return result.success ? result.data : [];
}
export function requireRemote(repository: string) {
    if (!repositories().includes(repository)) invalid("仓库未获宿主授权");
}
export function checkFiles(files: GitFile[], paths: GitPaths) {
    if (!files.length) invalid("相对于基线没有修改");
    for (const { path } of files) {
        const matches = (rule: string) =>
            rule.endsWith("/") ? path.startsWith(rule) : path === rule;
        if (
            !pathRule.safeParse(path).success ||
            /(?:^|\/)\.git(?:\/|$)/i.test(path) ||
            !paths.allow.some(matches) ||
            paths.deny.some(matches)
        )
            invalid("差异包含未获授权或不安全的路径");
    }
}

// Use only an isolated object database and index. Never check untrusted files
// out into the service's working tree, follow submodules or run repository hooks.
async function isolated<T>(
    repository: string,
    run: (
        git: (...args: string[]) => Promise<string>,
        directory: string,
    ) => Promise<T>,
) {
    requireRemote(repository);
    const local = isAbsolute(repository);
    const cwd = await mkdtemp(join(tmpdir(), "siddhi-git-"));
    const env = {
        PATH: process.env.PATH,
        HOME: cwd,
        LC_ALL: "C",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: local ? "file" : "https",
        GIT_CEILING_DIRECTORIES: dirname(cwd),
    };
    async function git(...args: string[]) {
        const { stdout } = await execute(
            "git",
            [
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "credential.helper=",
                "-c",
                "http.followRedirects=false",
                "-c",
                "fetch.fsckObjects=true",
                "-c",
                "core.protectNTFS=true",
                "-c",
                "core.protectHFS=true",
                ...args,
            ],
            {
                cwd,
                env,
                timeout: 30000,
                killSignal: "SIGKILL",
                maxBuffer: 2 * 1024 * 1024,
                encoding: "buffer",
            },
        );
        return new TextDecoder("utf-8", {
            fatal: true,
            ignoreBOM: true,
        }).decode(stdout);
    }
    try {
        if (
            local &&
            ((await realpath(repository)) !== repository ||
                (
                    await git(
                        "--git-dir=" + repository,
                        "rev-parse",
                        "--is-bare-repository",
                    )
                ).trim() !== "true")
        )
            invalid("仅允许已授权的裸仓库");
        return await run(git, cwd);
    } catch (error) {
        if (error instanceof Rejection) throw error;
        if (
            error instanceof Error &&
            "code" in error &&
            error.code === "ENOENT"
        )
            throw new Rejection(503, "GIT_UNAVAILABLE", "Git 或仓库不可用");
        if (
            error instanceof Error &&
            ("cmd" in error ||
                ("code" in error &&
                    error.code === "ERR_ENCODING_INVALID_ENCODED_DATA"))
        )
            invalid("无法读取引用或应用差异，请检查仓库、基线和补丁内容");
        throw error;
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
}
const fetchArgs = [
    "fetch",
    "--quiet",
    "--no-tags",
    "--no-recurse-submodules",
    "--no-auto-maintenance",
];
export async function resolveBaseline(repository: string, ref: string) {
    return isolated(repository, async (git) => {
        let target = ref;
        const literal = commitSha.safeParse(ref).success;
        if (!literal) {
            const names = ref.startsWith("refs/")
                ? [ref]
                : ["refs/heads/" + ref, "refs/tags/" + ref];
            if (!names.every((name) => /^refs\/(?:heads|tags)\/.+/.test(name)))
                invalid("请指定分支、标签或完整提交");
            const matches = (
                await git("ls-remote", "--refs", "--", repository, ...names)
            )
                .trim()
                .split("\n")
                .map((line) => line.split("\t"))
                .filter(([, name]) => names.includes(name));
            if (
                matches.length !== 1 ||
                !commitSha.safeParse(matches[0][0]).success
            )
                invalid("引用不存在或有歧义，请使用完整引用");
            target = matches[0][0];
        }
        await git(
            "init",
            "--quiet",
            "--template=",
            "--object-format=" + (target.length === 64 ? "sha256" : "sha1"),
        );
        await git(...fetchArgs, "--depth=1", "--", repository, target);
        const baseline = (
            await git("rev-parse", "--verify", "FETCH_HEAD^{commit}")
        ).trim();
        if (
            !commitSha.safeParse(baseline).success ||
            (literal && baseline !== ref)
        )
            invalid("基线必须为完整提交");
        return baseline;
    });
}
export async function inspectRevision(
    input: GitCheckout,
    data: SourceRevision,
) {
    const { baseline, repository, paths } = input;
    if (data.baseline !== baseline || data.checkoutId !== input.id)
        throw new Rejection(409, "GIT_BASELINE", "基线不匹配，请重新检出");
    return isolated(repository, async (git, cwd) => {
        await git(
            "init",
            "--quiet",
            "--template=",
            "--object-format=" + (baseline.length === 64 ? "sha256" : "sha1"),
        );
        await git(...fetchArgs, "--depth=1", "--", repository, baseline);
        if (
            (
                await git("rev-parse", "--verify", "FETCH_HEAD^{commit}")
            ).trim() !== baseline
        )
            invalid("无法复现基线");
        if ("commit" in data) {
            await git(...fetchArgs, "--", repository, data.commit);
            if (
                (
                    await git("rev-parse", "--verify", "FETCH_HEAD^{commit}")
                ).trim() !== data.commit
            )
                invalid("不是有效候选提交");
            await git("merge-base", "--is-ancestor", baseline, data.commit);
            await git("read-tree", data.commit);
        } else {
            await git("read-tree", baseline);
            await writeFile(join(cwd, "input.patch"), data.patch, {
                mode: 0o600,
            });
            await git(
                "apply",
                "--cached",
                "--whitespace=nowarn",
                "--",
                "input.patch",
            );
        }
        // Parse machine-readable records from the resulting tree, not patch
        // headers. A rename must authorize both deletion and addition.
        const diff = [
            "diff",
            "--cached",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
        ];
        const raw = (await git(...diff, "--raw", "-z", baseline, "--")).split(
            "\0",
        );
        const files: GitFile[] = [];
        for (let i = 0; i < raw.length - 1; i += 2) {
            const [, , , , status] = raw[i].split(" ");
            if (
                !/^:(?:000000|100644|100755) (?:000000|100644|100755) /.test(
                    raw[i],
                ) ||
                (status !== "A" && status !== "D" && status !== "M")
            )
                invalid("不接受链接、子模块或特殊文件变更");
            files.push({ status, path: raw[i + 1] });
        }
        checkFiles(files, paths);
        const patch = await git(
            ...diff,
            "--full-index",
            "--binary",
            baseline,
            "--",
        );
        if (!patch || patch.includes("\0") || Buffer.byteLength(patch) > 524288)
            invalid("差异为空或超过 512 KiB");
        return { patch, files, digest: sha256(patch) };
    });
}

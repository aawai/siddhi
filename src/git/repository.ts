import { execFile } from "node:child_process";
import { constants } from "node:fs";
import {
    lstat,
    mkdir,
    mkdtemp,
    open,
    readdir,
    realpath,
    rm,
    writeFile,
} from "node:fs/promises";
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
function matches(path: string, rules: string[]) {
    return rules.some((rule) =>
        rule.endsWith("/") ? path.startsWith(rule) : path === rule,
    );
}
function safe(path: string) {
    return (
        pathRule.safeParse(path).success &&
        !path.endsWith("/") &&
        !/(?:^|\/)\.git(?:\/|$)/i.test(path)
    );
}
function allowed(path: string, paths: GitPaths) {
    return matches(path, paths.allow) && !matches(path, paths.deny);
}
export function checkFiles(files: GitFile[], paths: GitPaths) {
    if (!files.length) invalid("相对于基线没有修改");
    for (const { path } of files)
        if (!safe(path) || !allowed(path, paths))
            invalid("差异包含未获授权或不安全的路径");
}

// Use only an isolated object database and index. Never check untrusted files
// out into the service's working tree, follow submodules or run repository hooks.
async function isolated<T>(
    repository: string,
    run: (
        git: (...args: string[]) => Promise<string>,
        directory: string,
        raw: (...args: string[]) => Promise<Buffer>,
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
    async function raw(...args: string[]) {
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
        return stdout;
    }
    async function git(...args: string[]) {
        return new TextDecoder("utf-8", {
            fatal: true,
            ignoreBOM: true,
        }).decode(await raw(...args));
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
        return await run(git, cwd, raw);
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
    scope: GitPaths = input.paths,
) {
    const { baseline, repository } = input;
    if (data.baseline !== baseline || data.checkoutId !== input.id)
        throw new Rejection(409, "GIT_BASELINE", "基线不匹配，请重新检出");
    return isolated(repository, async (git, cwd) => {
        await fetchBaseline(git, input);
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
            // Copy headers can read an unchanged source outside the write set.
            if (scope !== input.paths && /^copy (?:from|to) /m.test(data.patch))
                invalid("请以新增文件方式提交复制内容");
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
        return inspectIndex(git, input, scope);
    });
}

type Git = (...args: string[]) => Promise<string>;
async function fetchBaseline(git: Git, { repository, baseline }: GitCheckout) {
    await git(
        "init",
        "--quiet",
        "--template=",
        "--object-format=" + (baseline.length === 64 ? "sha256" : "sha1"),
    );
    await git(...fetchArgs, "--depth=1", "--", repository, baseline);
    if (
        (await git("rev-parse", "--verify", "FETCH_HEAD^{commit}")).trim() !==
        baseline
    )
        invalid("无法复现基线");
}
async function inspectIndex(
    git: Git,
    { baseline, paths }: GitCheckout,
    scope: GitPaths,
) {
    // Parse machine-readable records from the resulting tree, not patch
    // headers. A rename must authorize both deletion and addition.
    const diff = [
        "diff",
        "--cached",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
    ];
    const raw = (await git(...diff, "--raw", "-z", baseline, "--")).split("\0");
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
    if (paths !== scope) checkFiles(files, scope);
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
}

// The trusted runner mounts only this directory and must stop its entire
// process tree before returning. The index and object database stay outside.
export async function withGitWorkspace(
    input: GitCheckout,
    scope: GitPaths,
    readOnly: readonly string[],
    run: (directory: string) => Promise<void>,
) {
    const writable = (path: string) =>
        allowed(path, input.paths) && allowed(path, scope);
    const extra = new Set(readOnly);
    for (const path of extra)
        if (
            !safe(path) ||
            matches(path, scope.deny) ||
            matches(path, input.paths.deny) ||
            writable(path)
        )
            invalid("额外只读文件必须是授权范围内的独立文件");
    return isolated(input.repository, async (git, cwd, raw) => {
        await fetchBaseline(git, input);
        await git("read-tree", input.baseline);
        const root = join(cwd, "workspace");
        await mkdir(root, { mode: 0o700 });
        const original = new Map<string, { oid: string; mode: string }>();
        let remaining = 32 * 1024 * 1024;
        const entries = await git("ls-files", "--stage", "-z");
        for (const entry of entries.split("\0")) {
            if (!entry) continue;
            const tab = entry.indexOf("\t");
            const path = entry.slice(tab + 1);
            if (!writable(path) && !extra.has(path)) continue;
            const [mode, oid] = entry.slice(0, tab).split(" ");
            if (!safe(path) || (mode !== "100644" && mode !== "100755"))
                invalid("工作区不接受链接、子模块或特殊文件");
            if (original.size >= 2048) invalid("工作区文件过多");
            const data = await raw("cat-file", "blob", oid);
            remaining -= data.length;
            if (remaining < 0) invalid("工作区内容过大");
            const file = join(root, path);
            await mkdir(dirname(file), { recursive: true, mode: 0o700 });
            await writeFile(file, data, {
                flag: "wx",
                mode:
                    (mode === "100755" ? 0o500 : 0o400) |
                    (extra.has(path) ? 0 : 0o200),
            });
            original.set(path, { oid, mode });
        }
        for (const path of extra)
            if (!original.has(path)) invalid("只读文件不在基线中");
        await run(root);

        // No git add, filters, pathspec expansion, or worktree discovery on
        // executor output. Hash only bounded regular files, never a link.
        remaining = 32 * 1024 * 1024;
        let count = 0;
        const updates: { mode: string; oid: string; path: string }[] = [];
        const pending = [""];
        while (pending.length) {
            const parent = pending.pop()!;
            const directory = join(root, parent);
            if (!(await lstat(directory)).isDirectory())
                invalid("工作区目录无效");
            for (const name of await readdir(directory, {
                encoding: "buffer",
            })) {
                const path =
                    parent +
                    new TextDecoder("utf-8", {
                        fatal: true,
                        ignoreBOM: true,
                    }).decode(name);
                if (!safe(path) || ++count > 4096)
                    invalid("工作区路径无效或文件过多");
                const file = join(root, path);
                const stat = await lstat(file);
                if (stat.isDirectory()) {
                    pending.push(path + "/");
                    continue;
                }
                if (
                    !stat.isFile() ||
                    stat.nlink !== 1 ||
                    (!extra.has(path) && !writable(path))
                )
                    invalid("工作区包含链接、特殊文件或越界文件");
                remaining -= stat.size;
                if (remaining < 0 || stat.size > 2 * 1024 * 1024)
                    invalid("工作区内容过大");
                const handle = await open(
                    file,
                    constants.O_RDONLY | constants.O_NOFOLLOW,
                );
                try {
                    await writeFile(
                        join(cwd, "blob"),
                        await handle.readFile(),
                        { mode: 0o600 },
                    );
                } finally {
                    await handle.close();
                }
                const oid = (
                    await git("hash-object", "-w", "--no-filters", "--", "blob")
                ).trim();
                const mode = stat.mode & 0o100 ? "100755" : "100644";
                const before = original.get(path);
                original.delete(path);
                if (before?.oid === oid && before.mode === mode) continue;
                if (extra.has(path)) invalid("只读材料已修改");
                updates.push({ mode, oid, path });
            }
        }
        for (const path of extra)
            if (original.has(path)) invalid("只读材料已删除");
        // Remove both obsolete files and obsolete descendants before adding
        // their replacements: the index cannot hold a file and its subtree.
        for (const path of original.keys()) {
            await git(
                "--literal-pathspecs",
                "update-index",
                "--force-remove",
                "--",
                path,
            );
        }
        for (const { mode, oid, path } of updates)
            await git("update-index", "--add", "--cacheinfo", mode, oid, path);
        return inspectIndex(git, input, scope);
    });
}

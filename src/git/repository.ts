import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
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
import { sourcePath } from "../../shared/branches.ts";
import {
    type GitCheckout,
    type GitFile,
    type GitPaths,
    type GitRevision,
    type SourceRevision,
} from "../../shared/git.ts";
import { pathRule } from "../../shared/execution.ts";
import { fingerprint, invalid, notFound, Rejection, sha256 } from "../write.ts";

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

const isolatedConfig = [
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
];
function gitEnvironment(cwd: string, local: boolean) {
    return {
        GIT_SSL_CAINFO: local ? undefined : process.env.SIDDHI_GIT_CA_FILE,
        PATH: process.env.PATH,
        HOME: cwd,
        LC_ALL: "C",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: local ? "file" : "https",
        GIT_CEILING_DIRECTORIES: dirname(cwd),
        GIT_AUTHOR_NAME: "Siddhi",
        GIT_AUTHOR_EMAIL: "candidate@example.invalid",
        GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
        GIT_COMMITTER_NAME: "Siddhi",
        GIT_COMMITTER_EMAIL: "candidate@example.invalid",
        GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
    };
}

// Use only an isolated object database and index. Never check untrusted files
// out into the service's working tree, follow submodules or run repository hooks.
async function isolated<T>(
    repository: string,
    run: (
        git: (...args: string[]) => Promise<string>,
        directory: string,
        raw: (...args: string[]) => Promise<Buffer>,
        command: (args: string[], input: string) => Promise<Buffer>,
    ) => Promise<T>,
    signal?: AbortSignal,
) {
    requireRemote(repository);
    const local = isAbsolute(repository);
    const cwd = await mkdtemp(join(tmpdir(), "siddhi-git-"));
    const env = gitEnvironment(cwd, local);
    async function command(args: string[], input?: string) {
        const running = execute("git", [...isolatedConfig, ...args], {
            cwd,
            env,
            timeout: 30000,
            signal,
            killSignal: "SIGKILL",
            maxBuffer: 2 * 1024 * 1024,
            encoding: "buffer",
        });
        if (input !== undefined) {
            const stdin = running.child.stdin!;
            stdin.on("error", () => running.child.kill("SIGKILL"));
            stdin.end(input);
        }
        return (await running).stdout;
    }
    const raw = (...args: string[]) => command(args);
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
        return await run(git, cwd, raw, command);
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
// Run only against an isolated object database reconstructed from a frozen input.
// Keep credentials out of argv, Git configuration files and error messages.
export function publicationRemote(
    repository: string,
    cwd: string,
    signal: AbortSignal,
) {
    requireRemote(repository);
    if (!repository.startsWith("https://")) invalid("发布只允许 HTTPS 仓库");
    async function run(args: string[], authorization?: string) {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
        deadline.throwIfAborted();
        const env: NodeJS.ProcessEnv = gitEnvironment(cwd, false);
        if (authorization) {
            // Give receive-pack a fresh connection. On a reused discovery
            // connection libcurl can retry the POST after a lost response.
            env.GIT_CONFIG_COUNT = "3";
            env.GIT_CONFIG_KEY_0 = "http.extraHeader";
            env.GIT_CONFIG_VALUE_0 = "Authorization: Basic " + authorization;
            env.GIT_CONFIG_KEY_1 = "http.version";
            env.GIT_CONFIG_VALUE_1 = "HTTP/1.1";
            env.GIT_CONFIG_KEY_2 = "http.extraHeader";
            env.GIT_CONFIG_VALUE_2 = "Connection: close";
        }
        const child = spawn("git", [...isolatedConfig, ...args], {
            cwd,
            env,
            detached: true,
            stdio: ["ignore", "pipe", "ignore"],
        });
        // Terminate git-remote-https too; it may outlive the push process.
        const stop = () => {
            if (
                child.pid &&
                child.exitCode === null &&
                child.signalCode === null
            ) {
                try {
                    process.kill(-child.pid, "SIGKILL");
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== "ESRCH")
                        throw error;
                }
            }
        };
        deadline.addEventListener("abort", stop, { once: true });
        let output = "";
        let overflow = false;
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (data: string) => {
            if (overflow) return;
            if (output.length + data.length > 65536) {
                overflow = true;
                stop();
            } else output += data;
        });
        try {
            const [code] = await once(child, "close");
            // A completed push still needs its receipt if cancellation raced
            // with close. Never interpret a truncated ref listing as absence.
            if (code !== 0 || overflow) {
                deadline.throwIfAborted();
                invalid("远程 Git 操作未能核实");
            }
            return output;
        } finally {
            deadline.removeEventListener("abort", stop);
        }
    }
    return {
        async head(ref: string) {
            const name = "refs/heads/" + ref;
            const lines = await run([
                "ls-remote",
                "--refs",
                "--",
                repository,
                name,
            ]);
            let head: string | null = null;
            for (const line of lines.split("\n")) {
                const [sha, target] = line.split("\t");
                if (target !== name) continue;
                if (head || !commitSha.safeParse(sha).success)
                    invalid("无法核对远程分支");
                head = sha;
            }
            return head;
        },
        async verify(
            base: string,
            baseline: string,
            ref: string,
            head?: string,
        ) {
            const target = "refs/heads/" + base,
                source = "refs/heads/" + ref;
            const lines = (
                await run([
                    "ls-remote",
                    "--refs",
                    "--",
                    repository,
                    target,
                    source,
                ])
            )
                .trimEnd()
                .split("\n");
            const refs = new Map<string, string>();
            for (const line of lines) {
                const [sha, name] = line.split("\t");
                if (name !== target && name !== source) continue;
                if (refs.has(name)) invalid("远程分支不唯一");
                refs.set(name, sha);
            }
            if (refs.get(target) !== baseline || refs.get(source) !== head)
                invalid("远程基线或候选分支已变化");
        },
        async create(ref: string, commit: string, authorization: string) {
            const target = "refs/heads/" + ref;
            const output = await run(
                [
                    "push",
                    "--porcelain",
                    "--no-verify",
                    "--no-follow-tags",
                    "--recurse-submodules=no",
                    "--force-with-lease=" + target + ":",
                    "--",
                    repository,
                    commit + ":" + target,
                ],
                authorization,
            );
            if (
                !output
                    .split("\n")
                    .some((line) =>
                        line.startsWith("*\t" + commit + ":" + target + "\t"),
                    )
            )
                invalid("无法确认新建远程分支");
        },
    };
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
        let resolved = ref;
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
            resolved = matches[0][1];
            if (resolved.length > 240) invalid("完整引用不能超过 240 个字符");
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
        return { baseline, ref: resolved };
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
            await applyPatch(
                git,
                cwd,
                baseline,
                data.patch,
                scope !== input.paths,
            );
        }
        return inspectIndex(git, input, scope);
    });
}

type Git = (...args: string[]) => Promise<string>;
async function applyPatch(
    git: Git,
    cwd: string,
    baseline: string,
    patch: string,
    restricted: boolean,
) {
    // Copy headers can read an unchanged source outside the write set.
    if (restricted && /^copy (?:from|to) /m.test(patch))
        invalid("请以新增文件方式提交复制内容");
    await git("read-tree", baseline);
    await writeFile(join(cwd, "input.patch"), patch, {
        mode: 0o600,
    });
    await git("apply", "--cached", "--whitespace=nowarn", "--", "input.patch");
    await rm(join(cwd, "input.patch"));
}

async function buildCandidate(
    git: Git,
    cwd: string,
    checkout: GitCheckout,
    scope: GitPaths,
    patch: string,
) {
    await fetchBaseline(git, checkout);
    await applyPatch(git, cwd, checkout.baseline, patch, true);
    const inspected = await inspectIndex(git, checkout, scope);
    const tree = (await git("write-tree")).trim();
    const commit = commitSha.parse(
        (
            await git(
                "commit-tree",
                tree,
                "-p",
                checkout.baseline,
                "-m",
                "Siddhi hosted candidate",
            )
        ).trim(),
    );
    return { ...inspected, commit };
}

export function inspectHostedPatch(
    checkout: GitCheckout,
    scope: GitPaths,
    patch: string,
) {
    return isolated(checkout.repository, (git, cwd) =>
        buildCandidate(git, cwd, checkout, scope, patch),
    );
}

// Only the trusted host receives the repository. HEAD makes the checked
// object reachable for a separate --no-local clone, without a checkout here.
export async function withCandidate<T>(
    checkout: GitCheckout,
    revision: GitRevision,
    run: (
        cwd: string,
        sha: string,
        readChanged: (path: string) => Promise<string>,
    ) => Promise<T>,
): Promise<T> {
    const { repository, ref, baseline, paths } = checkout;
    if (revision.checkoutId !== checkout.id || revision.baseline !== baseline)
        throw new Rejection(409, "GIT_BASELINE", "基线不匹配，请重新检出");
    const { commit, patch, digest, files } = revision;
    if (
        !commit ||
        fingerprint({ repository, ref, baseline, paths }) !== checkout.digest ||
        Buffer.byteLength(patch) > 524288 ||
        sha256(patch) !== digest
    )
        throw new Rejection(409, "GIT_INTEGRITY", "候选提交与冻结记录不一致");
    return isolated(repository, async (git, cwd) => {
        const rebuilt = await buildCandidate(git, cwd, checkout, paths, patch);
        if (
            rebuilt.commit !== commit ||
            rebuilt.patch !== patch ||
            fingerprint(rebuilt.files) !== fingerprint(files)
        )
            throw new Rejection(
                409,
                "GIT_INTEGRITY",
                "候选提交与冻结记录不一致",
            );
        await git("update-ref", "HEAD", commit);
        return run(cwd, commit, async (path) => {
            if (!rebuilt.files.some((f) => f.path === path && f.status !== "D"))
                invalid("只能读取本候选实际修改的文件");
            return git("cat-file", "blob", commit + ":" + path);
        });
    });
}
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
type BranchRemote = {
    verify: (base: string, baseline: string, ref: string) => Promise<void>;
    create: (
        ref: string,
        commit: string,
        authorization: string,
    ) => Promise<void>;
};
export function withBranchRemote<T>(
    checkout: GitCheckout,
    signal: AbortSignal,
    run: (remote: BranchRemote) => Promise<T>,
) {
    return isolated(
        checkout.repository,
        async (git, cwd) => {
            signal.throwIfAborted();
            await fetchBaseline(git, checkout);
            return run(publicationRemote(checkout.repository, cwd, signal));
        },
        signal,
    );
}

// Observation never fetches the source commit. It may no longer be
// advertised, and there may be no local checkout after a restore.
export function readBranchHead(
    repository: string,
    ref: string,
    signal: AbortSignal,
) {
    return isolated(
        repository,
        async (_git, cwd) =>
            publicationRemote(repository, cwd, signal).head(ref),
        signal,
    );
}

// Stream one directory at a time. Only descend through eligible paths and
// never pass a pathname to Git: ls-tree pathspec support varies by version.
async function* sourceEntries(
    cwd: string,
    checkout: GitCheckout,
    path: string | undefined,
    signal: AbortSignal,
) {
    const { baseline, paths } = checkout;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
    const pending = [{ tree: baseline, prefix: "" }];
    let directories = 0;
    while (pending.length) {
        const { tree, prefix } = pending.pop()!;
        deadline.throwIfAborted();
        const child = spawn(
            "git",
            [...isolatedConfig, "ls-tree", "-lz", tree],
            {
                cwd,
                env: gitEnvironment(cwd, false),
                signal: deadline,
                killSignal: "SIGKILL",
                stdio: ["ignore", "pipe", "ignore"],
            },
        );
        const done = once(child, "close").then(
            ([code]) => code === 0,
            () => false,
        );
        let tail = "";
        let skipping = false;
        child.stdout.setEncoding("utf8");
        try {
            for await (const chunk of child.stdout) {
                const buffer: string = tail + chunk;
                let start = 0;
                for (;;) {
                    const end = buffer.indexOf("\0", start);
                    if (end < 0) break;
                    const line = buffer.slice(start, end);
                    start = end + 1;
                    if (skipping) {
                        skipping = false;
                        continue;
                    }
                    const match =
                        /^(040000 tree|100(?:644|755) blob) ([\da-f]+) +(\d+|-)\t(.+)$/u.exec(
                            line,
                        );
                    if (!match) continue;
                    const [, kind, oid, length, name] = match;
                    const file = prefix + name;
                    if (
                        name.includes("\ufffd") ||
                        !sourcePath.safeParse(file).success
                    )
                        continue;
                    if (kind === "040000 tree") {
                        const folder = file + "/";
                        if (matches(folder, paths.deny)) continue;
                        const needed =
                            path === undefined
                                ? matches(folder, paths.allow) ||
                                  paths.allow.some((rule) =>
                                      rule.startsWith(folder),
                                  )
                                : path.startsWith(folder);
                        if (!needed) continue;
                        if (++directories > 4096)
                            invalid("基线目录过多，请缩小检出路径");
                        pending.push({ tree: oid, prefix: folder });
                    } else if (
                        (path === undefined || file === path) &&
                        allowed(file, paths) &&
                        length !== "-" &&
                        Number(length) <= 524288
                    ) {
                        yield { file, oid, size: Number(length) };
                    }
                }
                // An oversized unterminated name cannot fit the path contract.
                // Discard the rest of this record rather than accumulating it.
                if (buffer.length - start > 1280) skipping = true;
                tail = skipping ? "" : buffer.slice(start);
            }
            if (!(await done) || tail || skipping) invalid("无法核对基线目录");
        } finally {
            if (child.exitCode === null && child.signalCode === null)
                child.kill("SIGKILL");
            await done;
        }
    }
}

// Read blobs in bounded batches so the listing never advertises unusable files.
export async function readSource(
    checkout: GitCheckout,
    path: string | undefined,
    signal: AbortSignal,
) {
    const { repository, baseline, paths } = checkout;
    if (
        path !== undefined &&
        (!sourcePath.safeParse(path).success || !allowed(path, paths))
    )
        notFound();
    if (!paths.allow.length) return { baseline, files: [] };
    return isolated(
        repository,
        async (git, cwd, _raw, command) => {
            signal.throwIfAborted();
            await fetchBaseline(git, checkout);
            const files: string[] = [];
            const batch: { oid: string; file: string; size: number }[] = [];
            const decoder = new TextDecoder("utf-8", {
                fatal: true,
                ignoreBOM: true,
            });
            let bytes = 0,
                total = 0,
                count = 0;
            let text: string | undefined;
            async function load() {
                signal.throwIfAborted();
                const data = await command(
                    ["cat-file", "--batch"],
                    batch.map((entry) => entry.oid + "\n").join(""),
                );
                let start = 0;
                for (const { oid, file, size } of batch) {
                    const end = data.indexOf(10, start);
                    if (
                        end < 0 ||
                        data.toString("ascii", start, end) !==
                            `${oid} blob ${size}` ||
                        data[end + 1 + size] !== 10
                    )
                        invalid("无法核对基线文件");
                    const body = data.subarray(end + 1, end + 1 + size);
                    start = end + 2 + size;
                    let value: string;
                    try {
                        value = decoder.decode(body);
                    } catch (error) {
                        if (error instanceof TypeError) continue;
                        throw error;
                    }
                    if (/[^\P{Cc}\t\n\r\f]/u.test(value)) continue;
                    if (path === undefined) files.push(file);
                    else text = value;
                }
                bytes = 0;
                batch.length = 0;
            }
            for await (const entry of sourceEntries(
                cwd,
                checkout,
                path,
                signal,
            )) {
                const { size } = entry;
                total += size;
                if (++count > 2048 || total > 32 * 1024 * 1024)
                    invalid("基线文件过多或过大，请缩小检出路径");
                if (bytes + size > 1024 * 1024) await load();
                batch.push(entry);
                bytes += size;
                if (path !== undefined) break;
            }
            if (batch.length) await load();
            if (path === undefined) return { baseline, files: files.sort() };
            if (text === undefined) notFound();
            return { baseline, path, text };
        },
        signal,
    );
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

import {
    closeSync,
    constants,
    fstatSync,
    openSync,
    readFileSync,
    readSync,
} from "node:fs";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { commitSha } from "../../../shared/git-reference.ts";
import { githubSlug } from "../../git/github.ts";
import { repositories } from "../../git/repository.ts";
import { invalid } from "../../write.ts";

const configuration = z.array(
    z.strictObject({
        repository: z.string(),
        username: z.string().regex(/^[\w.@-]{1,128}$/),
        tokenFile: z.string().refine(isAbsolute),
        immutableCandidates: z.literal(true),
    }),
);

export function destination(repository: string) {
    if (
        !repository.startsWith("https://") ||
        !repositories().includes(repository)
    )
        return null;
    const url = new URL(repository);
    const github = url.hostname === "github.com";
    const slug = github
        ? githubSlug(repository)
        : /^\/([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(url.pathname)?.[1];
    if (
        !slug ||
        slug.endsWith(".git") ||
        slug
            .split("/")
            .some((part) => part === "." || part === ".." || part === ".git")
    )
        return null;
    let entries: unknown;
    try {
        entries = JSON.parse(process.env.SIDDHI_GIT_PUBLICATIONS ?? "[]");
    } catch (error) {
        if (error instanceof SyntaxError) return null;
        throw error;
    }
    const parsed = configuration.safeParse(entries);
    if (!parsed.success) return null;
    const matches = parsed.data.filter(
        (entry) => entry.repository === repository,
    );
    if (matches.length !== 1) return null;
    return { ...matches[0], slug, github, origin: url.origin };
}

type Destination = z.infer<typeof configuration>[number] & {
    slug: string;
    github: boolean;
    origin: string;
};

// Validate the opened descriptor, not the name. Listing available destinations
// must not load tokens; reopen and recheck for each separately approved write.
export function credential(file: string, load: boolean) {
    let fd: number | undefined;
    try {
        fd = openSync(
            file,
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        const stat = fstatSync(fd);
        if (
            !stat.isFile() ||
            stat.uid !== process.geteuid?.() ||
            (stat.mode & 0o7777) !== 0o600 ||
            stat.nlink !== 1 ||
            stat.size < 1 ||
            stat.size > 4096
        )
            return null;
        if (!load) return "";
        const bytes = Buffer.alloc(stat.size + 1);
        if (readSync(fd, bytes) !== stat.size) return null;
        const token = bytes
            .toString("utf8", 0, stat.size)
            .replace(/\r?\n$/, "");
        return /^[!-~]+$/.test(token) ? token : null;
    } catch (error) {
        if (error instanceof Error && "code" in error) return null;
        throw error;
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}

const branch = z.object({
    ref: z.string(),
    sha: commitSha,
    repo: z.object({ full_name: z.string() }),
});
const responseSchema = z.object({
    number: z.int().positive(),
    html_url: z.string(),
    state: z.literal("open"),
    title: z.string(),
    head: branch,
    base: branch,
});
type Pull = {
    ref: string;
    base: string;
    title: string;
    headSha: string;
    baseSha: string;
};
export function verifyPull(
    { origin, slug, github }: Pick<Destination, "origin" | "slug" | "github">,
    expected: Pull,
    body: unknown,
) {
    const parsed = responseSchema.safeParse(body);
    if (!parsed.success) invalid("合并请求回执不完整，请人工核查");
    const { head, base, number, html_url, title } = parsed.data;
    const sameRepository = (name: string) =>
        github
            ? /^[\w-]+\/[\w.-]+$/.test(name) &&
              name.toLowerCase() === slug.toLowerCase()
            : name === slug;
    const prefix = `${origin}/`;
    const suffix = `/${github ? "pull" : "pulls"}/${number}`;
    if (
        !html_url.startsWith(prefix) ||
        !html_url.endsWith(suffix) ||
        !sameRepository(html_url.slice(prefix.length, -suffix.length)) ||
        !sameRepository(head.repo.full_name) ||
        !sameRepository(base.repo.full_name) ||
        title !== expected.title ||
        head.ref !== expected.ref ||
        base.ref !== expected.base ||
        head.sha !== expected.headSha ||
        base.sha !== expected.baseSha
    )
        invalid("合并请求回执与审批不符，请人工核查");
    return html_url;
}

export async function createPull(
    target: Destination,
    pull: Pull,
    token: string,
    signal: AbortSignal,
) {
    const { github, slug, origin } = target;
    const api = github ? "https://api.github.com" : `${origin}/api/v1`;
    const ca = process.env.SIDDHI_GIT_CA_FILE;
    signal.throwIfAborted();
    // One TLS request, no redirects or automatic retries. Use the same trust
    // bundle as the Git transport without changing global TLS settings.
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = request(
            `${api}/repos/${slug}/pulls`,
            {
                agent: false,
                ca: ca ? readFileSync(ca) : undefined,
                rejectUnauthorized: true,
                method: "POST",
                signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
                headers: {
                    Authorization: `${github ? "Bearer" : "token"} ${token}`,
                    "Content-Type": "application/json",
                    Accept: "application/json",
                    "User-Agent": "Siddhi-Git",
                },
            },
            resolve,
        );
        // Abort can emit a request error even after headers have arrived.
        req.once("error", reject);
        req.end(
            JSON.stringify({
                title: pull.title,
                head: pull.ref,
                base: pull.base,
            }),
        );
    });
    if (response.statusCode !== 201) {
        response.destroy();
        invalid("无法确认合并请求已创建，请人工核查");
    }
    const decoder = new TextDecoder("utf8", { fatal: true });
    let text = "",
        size = 0;
    for await (const value of response) {
        size += value.byteLength;
        if (size > 1024 * 1024) invalid("合并请求回执过大，请人工核查");
        text += decoder.decode(value, { stream: true });
    }
    let body: unknown;
    try {
        body = JSON.parse(text + decoder.decode());
    } catch (error) {
        if (error instanceof SyntaxError)
            invalid("合并请求回执无法解析，请人工核查");
        throw error;
    }
    return verifyPull(target, pull, body);
}

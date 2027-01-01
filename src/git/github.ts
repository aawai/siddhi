import { z } from "zod";
import { commitSha } from "../../shared/git-reference.ts";
import { ciEvent, mergeRequest } from "../../shared/git.ts";
import { invalid, Rejection } from "../write.ts";
import { requireRemote } from "./repository.ts";

export function githubSlug(repository: string) {
    return (
        /^https:\/\/github\.com\/([\w-]+\/[\w.-]+?)(?:\.git)?$/.exec(
            repository,
        )?.[1] ?? null
    );
}
export function checkPullUrl(repository: string, url: string) {
    const slug = githubSlug(repository);
    const match =
        /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/pull\/[1-9]\d*$/.exec(url);
    if (!slug || match?.[1].toLowerCase() !== slug.toLowerCase())
        invalid("PR 必须来自检出仓库");
}
const ci = ciEvent.omit({ operationId: true, revisionId: true, commit: true });
const request = mergeRequest.omit({
    operationId: true,
    revisionId: true,
    commit: true,
});
export type GitEvent = z.infer<typeof ci> | z.infer<typeof request>;
const run = z.object({
    id: z.int().positive(),
    head_sha: commitSha,
    name: z.string(),
    html_url: z.string().nullable(),
    status: z.string(),
    conclusion: z.string().nullable(),
});
const checks = z.object({
    check_runs: z.array(run),
    total_count: z.int().nonnegative(),
});
const statuses = z.object({
    sha: commitSha,
    total_count: z.int().nonnegative(),
    statuses: z.array(
        z.object({
            id: z.int().positive(),
            context: z.string(),
            state: z.enum(["success", "failure", "error", "pending"]),
            target_url: z.string().nullable(),
        }),
    ),
});
const pulls = z.array(
    z.object({
        html_url: z.string(),
        head: z.object({ sha: commitSha }),
        base: z.object({ repo: z.object({ full_name: z.string() }) }),
    }),
);
function unavailable(): never {
    throw new Rejection(
        503,
        "GITHUB_UNAVAILABLE",
        "GitHub 同步不可用或数据不完整，请稍后重试",
    );
}
async function page<T>(url: string, schema: z.ZodType<T>, signal: AbortSignal) {
    const response = await fetch(url, {
        method: "GET",
        redirect: "error",
        credentials: "omit",
        signal,
        headers: {
            Accept: "application/vnd.github+json",
            "User-Agent": "Siddhi-Git",
        },
    });
    if (!response.ok || !response.body) {
        await response.body?.cancel();
        unavailable();
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf8", { fatal: true });
    let size = 0,
        text = "";
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 4 * 1024 * 1024) {
            await reader.cancel();
            unavailable();
        }
        text += decoder.decode(value, { stream: true });
    }
    const body = schema.parse(JSON.parse(text + decoder.decode()));
    return { body, next: response.headers.get("link")?.includes('rel="next"') };
}
export async function readGitHub(repository: string, commit: string) {
    requireRemote(repository);
    const slug = githubSlug(repository);
    if (!slug || !/^[a-f0-9]{40}$/.test(commit))
        invalid("只支持同步已授权的 GitHub 仓库提交");
    const base = `https://api.github.com/repos/${slug}/commits/${commit}`;
    const fallback = `https://github.com/${slug}/commit/${commit}`;
    const signal = AbortSignal.timeout(20000);
    const events: GitEvent[] = [];
    // Build each URL here, never follow an upstream Link or target_url.
    async function pages<T>(
        resource: string,
        schema: z.ZodType<T>,
        consume: (value: T) => void,
    ) {
        for (let number = 1; number <= 10; number++) {
            const { body, next } = await page(
                `${base}/${resource}?per_page=100&page=${number}`,
                schema,
                signal,
            );
            consume(body);
            if (!next) return;
        }
        unavailable();
    }
    try {
        await pages("pulls", pulls, (rows) => {
            for (const row of rows) {
                if (
                    row.head.sha !== commit ||
                    row.base.repo.full_name.toLowerCase() !== slug.toLowerCase()
                )
                    continue;
                checkPullUrl(repository, row.html_url);
                events.push(
                    request.parse({ kind: "github", url: row.html_url }),
                );
            }
        });
        let expected = 0,
            received = 0;
        await pages("check-runs", checks, (rows) => {
            expected = rows.total_count;
            received += rows.check_runs.length;
            for (const row of rows.check_runs) {
                if (row.head_sha !== commit) unavailable();
                const status =
                    row.status === "completed"
                        ? row.conclusion === "success"
                            ? "passed"
                            : [
                                    "cancelled",
                                    "skipped",
                                    "neutral",
                                    "stale",
                                ].includes(row.conclusion ?? "")
                              ? "cancelled"
                              : "failed"
                        : row.status === "in_progress"
                          ? "running"
                          : "pending";
                events.push(
                    ci.parse({
                        name: row.name,
                        status,
                        externalId: `check:${row.id}`,
                        url: ci.shape.url.safeParse(row.html_url).success
                            ? row.html_url
                            : fallback,
                    }),
                );
            }
        });
        if (received !== expected) unavailable();
        expected = received = 0;
        await pages("status", statuses, (rows) => {
            if (rows.sha !== commit) unavailable();
            expected = rows.total_count;
            received += rows.statuses.length;
            for (const row of rows.statuses) {
                events.push(
                    ci.parse({
                        name: row.context,
                        externalId: `status:${row.id}`,
                        status:
                            row.state === "success"
                                ? "passed"
                                : row.state === "pending"
                                  ? "pending"
                                  : "failed",
                        url: ci.shape.url.safeParse(row.target_url).success
                            ? row.target_url
                            : fallback,
                    }),
                );
            }
        });
        if (received !== expected) unavailable();
        return events;
    } catch (error) {
        if (error instanceof Rejection) throw error;
        if (
            error instanceof TypeError ||
            error instanceof SyntaxError ||
            error instanceof z.ZodError ||
            signal.aborted
        )
            unavailable();
        throw error;
    }
}

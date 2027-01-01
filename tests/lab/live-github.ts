import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { z } from "zod";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import { openDatabase } from "../../src/database/instance.ts";
import { listen } from "../../src/server.ts";
import { peopleAt, samplePassword } from "../support/identity.ts";
import { gitOverview } from "../../shared/git.ts";
import type { Receipt } from "../../shared/items.ts";

// Opt-in, public GitHub GETs only. The historical sample may be unavailable
// under rate limiting; do not silently substitute manually registered checks.
assert.ok(process.argv[2], "需要证据目录");
const output = resolve(process.argv[2]);
await mkdir(output, { recursive: true, mode: 0o700 });
const slug = "sindresorhus/p-limit";
const repository = `https://github.com/${slug}.git`;
process.env.SIDDHI_GIT_REPOSITORIES = JSON.stringify([repository]);
const cases = [
    {
        number: 108,
        baseline: "42599ebbbb1228a5bdab381fcf8f4ac20eb8d551",
        commit: "1183b5d50a21a3b5825bdf111341552d3de35701",
        allow: ["index.js", "test.js"],
    },
    {
        number: 109,
        baseline: "df476048d023ff868cd45b35ee47f5fb0ca2b25a",
        commit: "e7ad1d7688b111c7406869971e5e6d61a385007e",
        allow: [
            "index.d.ts",
            "index.js",
            "index.test-d.ts",
            "readme.md",
            "test.js",
        ],
    },
];
const now = () => new Date().toISOString();
const started = now();
const events: object[] = [];
const network: { at: string; method: string; path: string; status: number }[] =
    [];
const transport = channel("undici:request:headers");
function record(message: unknown) {
    const { request, response } = message as {
        request: { origin: string; method: string; path: string };
        response: { statusCode: number };
    };
    if (
        request.origin === "https://api.github.com" &&
        request.path.startsWith(`/repos/${slug}/commits/`)
    )
        network.push({
            at: now(),
            method: request.method,
            path: request.path,
            status: response.statusCode,
        });
}
const cleanup: (() => Promise<void>)[] = [];
let step = "start";
let result = "incomplete";
let origin = "";
async function save() {
    await writeFile(
        join(output, "github.json"),
        JSON.stringify(
            {
                started,
                updated: now(),
                command:
                    "node --import ./scripts/offline.ts --import reylo/register tests/lab/live-github.ts <evidence-directory>",
                node: process.version,
                origin,
                repository,
                cases,
                step,
                result,
                productGitHubResponses: network,
                events,
            },
            null,
            2,
        ) + "\n",
        { mode: 0o600 },
    );
}
const publicRepository = z.object({
    full_name: z.string(),
    private: z.boolean(),
    license: z.object({ spdx_id: z.string() }),
});
const pullRequests = z.array(
    z.object({
        number: z.int(),
        html_url: z.url(),
        merged_at: z.string().nullable(),
        head: z.object({ sha: z.string() }),
        base: z.object({
            sha: z.string(),
            repo: z.object({ full_name: z.string() }),
        }),
    }),
);
const checkRuns = z.object({
    total_count: z.int(),
    check_runs: z.array(
        z.object({
            id: z.int(),
            head_sha: z.string(),
            name: z.string(),
            html_url: z.url(),
            status: z.string(),
            conclusion: z.string().nullable(),
        }),
    ),
});
const commitStatus = z.object({
    sha: z.string(),
    total_count: z.int(),
    state: z.string(),
    statuses: z.array(
        z.object({
            id: z.int(),
            context: z.string(),
            state: z.string(),
            target_url: z.string().nullable(),
        }),
    ),
});
async function publicRead<T>(path: string, schema: z.ZodType<T>) {
    const url = `https://api.github.com/repos/${slug}${path}`;
    const res = await fetch(url, {
        method: "GET",
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.timeout(20000),
        headers: {
            Accept: "application/vnd.github+json",
            "User-Agent": "Siddhi-Git",
        },
    });
    assert.equal(res.status, 200);
    const data = schema.parse(await res.json());
    events.push({
        at: now(),
        independentGET: url,
        status: res.status,
        date: res.headers.get("date"),
        requestId: res.headers.get("x-github-request-id"),
        body: data,
    });
    return data;
}
try {
    const root = await mkdtemp(join(output, "db-"));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const db = await openDatabase(root);
    cleanup.push(db.stop);
    const server = await listen({
        database: () => db,
        ready: db.ready,
        port: 0,
        log: () => {},
    });
    cleanup.push(server.stop);
    origin = `http://127.0.0.1:${server.port}`;
    const { a, scope } = await peopleAt(origin);
    const { id, revision } = await a.write<Receipt>("/items", {
        ...scope,
        title: "核对 p-limit 两次修复的提交与公开检查",
        operationId: crypto.randomUUID(),
    });
    const path = `/items/${id}/git`;
    async function api(endpoint: string, body?: object, expected = 200) {
        const response = body
            ? await a.post(path + endpoint, body)
            : await a.send(path + endpoint);
        const json = await response.json();
        events.push({
            at: now(),
            step,
            method: body ? "POST" : "GET",
            path: "/api/v1" + path + endpoint,
            body,
            status: response.status,
            requestId: response.headers.get("x-request-id"),
            response: json,
        });
        assert.equal(response.status, expected);
        return json;
    }
    const overview = async () => gitOverview.parse(await api(""));
    const bound: {
        revisionId: string;
        commit: string;
        operationId: string;
        number: number;
    }[] = [];
    for (const { number, baseline, commit, allow } of cases) {
        step = `checkout ${number}`;
        const checkout = {
            revision,
            repository,
            ref: baseline,
            paths: { allow, deny: [] },
            operationId: crypto.randomUUID(),
        };
        const { id: checkoutId } = z
            .object({ id: z.uuid() })
            .parse(await api("/checkouts", checkout));
        assert.deepEqual(await api("/checkouts", checkout), { id: checkoutId });
        step = `revision ${number}`;
        const candidate = {
            checkoutId,
            baseline,
            revision,
            commit,
            operationId: crypto.randomUUID(),
        };
        const { id: revisionId } = z
            .object({ id: z.uuid() })
            .parse(await api("/revisions", candidate));
        assert.deepEqual(await api("/revisions", candidate), {
            id: revisionId,
        });
        const before = await overview();
        assert.equal(before.currentRevisionId, revisionId);
        const base = before.checkouts.find((row) => row.id === checkoutId)!;
        assert.equal(base.baseline, baseline);
        assert.equal(base.ref, baseline);
        assert.equal(base.repository, repository);
        const change = before.revisions.find((row) => row.id === revisionId)!;
        assert.equal(change.commit, commit);
        assert.equal(change.checkoutId, checkoutId);
        assert.deepEqual(change.files.map((file) => file.path).sort(), allow);
        assert.ok(
            change.patch.length < 10000 &&
                !change.patch.includes("GIT binary patch"),
        );
        assert.ok(
            ![...before.requests, ...before.ci].some(
                (row) => row.revisionId === revisionId,
            ),
        );
        step = `sync ${number}`;
        const operationId = crypto.randomUUID();
        const sync = { revisionId, operationId };
        const offset = network.length;
        transport.subscribe(record);
        try {
            assert.deepEqual(await api("/sync", sync), { id: revisionId });
            const after = await overview();
            const count = network.length;
            step = `replay ${number}`;
            assert.deepEqual(await api("/sync", sync), { id: revisionId });
            assert.equal(network.length, count);
            assert.deepEqual(await overview(), after);
        } finally {
            transport.unsubscribe(record);
        }
        const endpoints = ["pulls", "check-runs", "status"].map(
            (resource) => `/commits/${commit}/${resource}?per_page=100&page=1`,
        );
        assert.deepEqual(
            network
                .slice(offset)
                .map(({ method, path, status }) => [method, path, status]),
            endpoints.map((endpoint) => [
                "GET",
                `/repos/${slug}${endpoint}`,
                200,
            ]),
        );
        bound.push({ revisionId, commit, operationId, number });
        await save();
    }
    step = "cross-revision conflict";
    const [first, last] = bound;
    const final = await overview();
    assert.equal(final.currentRevisionId, last.revisionId);
    const conflict = await api(
        "/sync",
        { revisionId: last.revisionId, operationId: first.operationId },
        409,
    );
    z.object({
        error: z.object({ code: z.literal("IDEMPOTENCY_CONFLICT") }),
    }).parse(conflict);
    assert.deepEqual(
        await api("/sync", {
            revisionId: first.revisionId,
            operationId: first.operationId,
        }),
        { id: first.revisionId },
    );
    assert.deepEqual(await overview(), final);
    assert.equal(final.requests.length, 2);
    assert.equal(final.pushes.length, 0);
    assert.equal(final.revisions.length, 2);
    assert.equal(final.checkouts.length, 2);
    const { rows } = await db.pool.query(
        `select r.operation_id,r.resource_id,r.digest,r.result,a.details from receipts r join audit a using(workspace_id,actor_id,command,operation_id) where r.command='git.write' order by a.id`,
    );
    events.push({ at: now(), gitWriteReceipts: rows });
    assert.equal(rows.length, 6);
    step = "independent public API comparison";
    const metadata = await publicRead("", publicRepository);
    assert.equal(metadata.private, false);
    assert.equal(metadata.license.spdx_id, "MIT");
    for (const { revisionId, commit, number, operationId } of bound) {
        const endpoint = (name: string) =>
            `/commits/${commit}/${name}?per_page=100&page=1`;
        const pulls = await publicRead(endpoint("pulls"), pullRequests);
        const checks = await publicRead(endpoint("check-runs"), checkRuns);
        const status = await publicRead(endpoint("status"), commitStatus);
        const pr = pulls.find((r) => r.number === number);
        assert.ok(pr);
        assert.ok(pr.merged_at);
        assert.equal(pr.head.sha, commit);
        assert.equal(pr.base.repo.full_name, slug);
        const request = final.requests.find(
            (r) => r.revisionId === revisionId,
        )!;
        assert.equal(request.url, pr.html_url);
        assert.equal(request.source, "github");
        assert.equal(request.commit, commit);
        assert.equal(request.headSha, commit);
        assert.equal(status.sha, commit);
        assert.equal(status.total_count, 0);
        const ci = final.ci.filter((row) => row.revisionId === revisionId);
        assert.ok(ci.length > 0);
        assert.equal(ci.length, checks.total_count);
        for (const check of checks.check_runs) {
            assert.equal(check.head_sha, commit);
            assert.equal(check.conclusion, "success");
            const run = ci.find(
                (row) => row.externalId === `check:${check.id}`,
            )!;
            assert.equal(run.source, "github");
            assert.equal(run.commit, commit);
            assert.equal(run.url, check.html_url);
            assert.equal(run.name, check.name);
            assert.equal(run.status, "passed");
        }
        const receipt = rows.find((row) => row.operation_id === operationId);
        assert.equal(receipt.resource_id, revisionId);
        assert.equal(receipt.details.commit, commit);
        assert.equal(receipt.details.count, ci.length + 1);
        assert.equal(receipt.details.source, "github");
    }
    step = "browser login";
    const browser = await chromium.launch();
    cleanup.push(() => browser.close());
    const page = await browser.newPage({
        viewport: { width: 1440, height: 1280 },
    });
    await page.route("**/*", (route) =>
        new URL(route.request().url()).origin === origin
            ? route.continue()
            : route.abort(),
    );
    page.setDefaultTimeout(10000);
    await page.goto(origin);
    await page.getByLabel("账号名").fill("甲");
    await page.getByLabel(/口令/).fill(samplePassword);
    await page.getByRole("button", { name: "登录", exact: true }).click();
    await page.getByRole("button", { name: "记一件事", exact: true }).waitFor();
    step = "browser Git panel";
    await page.goto(`${origin}/items/${id}`);
    await page.getByText("Git 工作区", { exact: true }).click();
    for (const selected of [last, first]) {
        step = `browser ${selected.number}`;
        await page.getByLabel("查看候选").selectOption(selected.revisionId);
        const panel = page.locator(".git-panel");
        const link = panel.getByRole("link", {
            name: `https://github.com/${slug}/pull/${selected.number}`,
            exact: true,
        });
        await link.waitFor();
        const text = await panel.innerText();
        assert.ok(text.includes(`已同步提交 ${selected.commit}`));
        assert.equal(text.includes("正在查看历史候选"), selected === first);
        for (const run of final.ci)
            assert.equal(
                text.includes(run.externalId),
                run.revisionId === selected.revisionId,
            );
        const image = `pr-${selected.number}.png`;
        await panel.screenshot({ path: join(output, image) });
        events.push({ at: now(), image, selected, text });
    }
    step = "complete";
    result = "passed";
} catch (error) {
    events.push({
        at: now(),
        step,
        error: error instanceof Error ? error.name : "unknown",
        line:
            error instanceof Error
                ? error.stack
                      ?.split("\n")
                      .find((line) => line.includes("live-github.ts"))
                      ?.trim()
                : undefined,
    });
    console.error(
        step,
        error instanceof Error ? error.message.slice(0, 300) : "error",
    );
    process.exitCode = 1;
} finally {
    for (const stop of cleanup.reverse()) await stop();
    await save();
    console.log({ started, finished: now(), step, result, network });
}

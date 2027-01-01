// Opt-in: two installed native agents, an offline inference server and a
// disposable loopback HTTPS forge. Never run this against a user's repository.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { hash, randomUUID as id } from "node:crypto";
import { once } from "node:events";
import {
    cp,
    mkdir,
    mkdtemp,
    rm,
    writeFile,
    readFile,
    realpath,
} from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { chromium, expect } from "@playwright/test";
import { applyPatch, createTwoFilesPatch } from "diff";
import { accountView } from "../../shared/accounts.ts";
import { approvalList } from "../../shared/approvals.ts";
import { executionOverview } from "../../shared/execution.ts";
import { gitOverview } from "../../shared/git.ts";
import { softwareCapability } from "../../shared/hosted.ts";
import { modelDirectory } from "../../shared/providers.ts";
import { liveNode } from "../../src/execution/identity.ts";
import {
    executionTransaction,
    sendEvent,
} from "../../src/execution/service.ts";
import { inspectHostedPatch, withCandidate } from "../../src/git/repository.ts";
import { startSandbox } from "../../src/sandbox/runtime.ts";
import { listen } from "../../src/server.ts";
import { dataRoot, rootForRecovery } from "../support/database.ts";
import { openDatabase } from "../../src/database/instance.ts";
import { channel } from "node:diagnostics_channel";
import type { ClientRequest } from "node:http";
import { delegationTrial } from "./delegation.ts";
import { beginClosure } from "./node-closure.ts";
import { selection } from "../support/delivery.ts";
import { softwareFixture } from "../support/git.ts";
import {
    peopleAt,
    samplePassword,
    browserClient,
} from "../support/identity.ts";

const exec = promisify(execFile);
const task = [
    "Repair recover in src/save.ts. Read the recovery tests. Preserve the exported types and signature. Write the full TypeScript file once.",
    "AC1: Resolve the id in a single expression. First await api.find(session.operation). Keep the existing awaited api.create call with both original arguments as the lazy nullish (??) fallback ONLY. Session has no id. Do not return from either lookup branch.",
    "Then read the latest document exactly once with that ID. The following outcomes apply equally after finding or creating the ID:",
    "AC3: If the document is null, only return denied. Do not reveal the draft.",
    "AC2: Otherwise, if draft differs from submitted, return conflict with the latest document and the draft. A confirmed miss followed by a new create and an edited draft MUST also return conflict. If unchanged return saved with the latest document.",
].join("\n");
const prTask = [
    "Repair recover in src/save.ts. Keep the API unchanged. Update only the body of recover. Read test/recovery.ts. Write the whole source file once.",
    "AC1: Call api.find first with session.operation. Only on null, call api.create with session.operation and session.submitted. Use one expression with a lazy nullish fallback to get the id, then await api.read on that id.",
    "AC3: When the read returns null, return denied without a draft.",
    "AC2: In all other cases compare ONLY session.draft and session.submitted. If different, return conflict with the latest document and session.draft. If equal return saved with the latest document. Remote document.body is irrelevant to this comparison.",
].join("\n");
const baseline = "496b116821161be56d4ed7ff604112dd718c4eef";

function savePatch(base: string, edit: string) {
    return createTwoFilesPatch(
        "a/src/save.ts",
        "b/src/save.ts",
        base,
        edit,
    ).replace(/^=+\n/, "diff --git a/src/save.ts b/src/save.ts\n");
}

// Give the agent an actual uncommitted change, not a description of it.
// Neither this input nor the checkpoint becomes a candidate on its own.
const receiptLookup = [
    "    const prior = await api.find(session.operation);",
    "    const id = prior ?? await api.create(session.operation, session.submitted);",
].join("\n");

// The fixture remains unchanged; this verifier-owned file exists only in the offline clone.
const missingReceiptCase = `import { test } from "node:test";
import assert from "node:assert/strict";
import { recover } from "../src/save.ts";
test("AC2: unsent edit survives a confirmed miss", async () => {
    const doc = { id: "new", version: 2, body: "server update" };
    const result = await recover({
        async find() { return null; },
        async create(op, body) { assert.equal(op, "lost"); assert.equal(body, "sent"); return doc.id; },
        async read(id) { assert.equal(id, doc.id); return doc; },
    }, { operation: "lost", submitted: "sent", draft: "offline" });
    assert.deepEqual(result, { state: "conflict", document: doc, draft: "offline" });
});
test("AC3: denied immediately after an original receipt miss", async () => {
    const result = await recover({
        async find() { return null; },
        async create() { return "new"; },
        async read() { return null; },
    }, { operation: "absent", submitted: "sent", draft: "protected" });
    assert.deepEqual(result, { state: "denied" });
});
`;

async function typecheck(root: string, input: string, gatewaySocket: string) {
    const directory = await realpath(
        "node_modules/tsrs/../@tsrs/linux-" + process.arch + "-gnu",
    );
    const workspace = await mkdtemp(join(root, "checker-"));
    // This build of tsrs loads declarations next to the executable. Give the
    // checker only its pinned runtime, standard library and one plain source file.
    // The candidate runtime uses a different workspace and never sees the compiler.
    await cp(directory, join(workspace, "compiler"), {
        recursive: true,
        filter: (name) =>
            name === directory ||
            name.endsWith("/tsrs") ||
            name.endsWith(".d.ts"),
    });
    await writeFile(join(workspace, "save.ts"), input);
    const diagnostics: string[] = [];
    const checker = await startSandbox({
        executable: process.execPath,
        tools: { tsrs: join(directory, "tsrs") },
        workspace,
        gatewaySocket,
        deadline: new Date(Date.now() + 15000),
        signal: AbortSignal.timeout(15000),
        args: [
            "-e",
            'const result = require("node:child_process").spawnSync("./compiler/tsrs",["--singleThreaded","--declaration","--emitDeclarationOnly","--outDir","api","--strict","--target","es2023","--ignoreConfig","save.ts"],{stdio:"inherit",env:{...process.env,RAYON_NUM_THREADS:"1"}});process.exit(result.status ?? 1)',
        ],
        onLine(line) {
            if (diagnostics.length < 8)
                diagnostics.push(...(line.match(/TS\d+/g) ?? []));
        },
    });
    const exit = await checker.stopped;
    assert.equal(exit.reason, "exit");
    assert.equal(exit.code, 0, "isolated TypeScript: " + diagnostics.join(","));
    return readFile(join(workspace, "api/save.d.ts"), "utf8");
}

// Reconstruct the exact object in a new clone. No test code from the model is
// run on the verifier host. Its isolated PID namespace has no model channel.
async function verify(
    root: string,
    repository: string,
    commit: string,
    expectedApi?: string,
) {
    const workspace = await mkdtemp(join(root, "verify-"));
    const env = {
        PATH: process.env.PATH,
        HOME: root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ALLOW_PROTOCOL: "file",
    };
    const git = async (...args: string[]) =>
        (await exec("git", args, { cwd: workspace, env })).stdout.trim();
    await git(
        "clone",
        "--no-local",
        "--quiet",
        "--no-checkout",
        repository,
        ".",
    );
    await git("checkout", "--detach", commit);
    assert.equal(await git("rev-parse", "HEAD"), commit);
    if (commit !== baseline)
        assert.equal(await git("rev-parse", "HEAD^"), baseline);
    await rm(join(workspace, ".git"), { recursive: true });
    await writeFile(join(workspace, "test/supplement.ts"), missingReceiptCase, {
        flag: "wx",
    });
    const gatewaySocket = join(root, "offline.sock");
    const sink = createServer((socket) => socket.destroy());
    sink.listen(gatewaySocket);
    await once(sink, "listening");
    const records: string[] = [];
    let publicApi: string;
    try {
        publicApi = await typecheck(
            root,
            await readFile(join(workspace, "src/save.ts"), "utf8"),
            gatewaySocket,
        );
        if (commit !== baseline)
            assert.equal(
                publicApi,
                expectedApi,
                "the public TypeScript API changed",
            );
        const session = await startSandbox({
            executable: process.execPath,
            workspace,
            gatewaySocket,
            deadline: new Date(Date.now() + 15000),
            signal: AbortSignal.timeout(15000),
            args: [
                "--test",
                "--test-isolation=none",
                "--test-reporter=tap",
                "test/recovery.ts",
                "test/supplement.ts",
            ],
            onLine(line) {
                if (records.length < 1024) records.push(line);
            },
        });
        const exit = await session.stopped;
        assert.equal(exit.reason, "exit");
        assert.equal(
            exit.code,
            commit === baseline ? 1 : 0,
            JSON.stringify(
                records
                    .filter((line) =>
                        /^(?:not )?ok \d+ (?:- )?AC[123]:/.test(line),
                    )
                    .map((line) => line.startsWith("ok")),
            ),
        );
    } finally {
        await new Promise<void>((resolve) => sink.close(() => resolve()));
    }
    const results = records
        .filter((l) => /^(?:not )?ok \d+ (?:- )?AC[123]:/.test(l))
        .map((l) => l.startsWith("ok"));
    assert.deepEqual(
        results,
        commit === baseline
            ? [false, true, false, false, false, false, true]
            : [true, true, true, true, true, true, true],
    );
    return { checks: results, publicApi };
}

test("S07–10 · Native hosted trial", { timeout: 3000000 }, async (t) => {
    const cases = [
        "omp",
        "codex",
        "takeback",
        "revoke",
        "shutdown",
        "decline",
    ] as const;
    const selected = cases.filter(
        (s) =>
            !process.env.SIDDHI_TRIAL_CASE ||
            s === process.env.SIDDHI_TRIAL_CASE,
    );
    const delegated = process.env.SIDDHI_TRIAL_CASE === "delegation";
    assert.ok(delegated || selected.length, "Invalid SIDDHI_TRIAL_CASE");
    const modelOrigin = process.env.SIDDHI_TRIAL_ORIGIN!;
    const remote = process.env.SIDDHI_TRIAL_REPOSITORY!;
    assert.match(modelOrigin, /^http:\/\/127\.0\.0\.1:\d+$/);
    if (!delegated)
        assert.match(
            remote,
            /^https:\/\/127\.0\.0\.1:\d+\/[\w-]+\/sample\.git$/,
        );
    const output = process.argv[2];
    assert.ok(output);
    await mkdir(output, { recursive: true, mode: 0o700 });
    const cleanup: (() => Promise<void>)[] = [];
    t.after(async () => {
        for (const stop of cleanup.reverse()) await stop();
    });
    const root = await dataRoot(t);
    const sample = await softwareFixture(root);
    assert.equal(sample.baseline, baseline);
    process.env.SIDDHI_GIT_REPOSITORIES = JSON.stringify(
        delegated ? [sample.remote] : [sample.remote, remote],
    );
    const { checks: original, publicApi } = await verify(
        root,
        sample.remote,
        baseline,
    );
    console.log({ baseline, original });
    const db = await openDatabase(await rootForRecovery(t));
    cleanup.push(db.stop);
    const upstream = new URL(modelOrigin).host;
    const requests = channel("http.client.request.start");
    const outbound: {
        op: string;
        start: number;
        end?: number;
        complete?: boolean;
    }[] = [];
    const countExit = (event: unknown) => {
        const { request } = event as { request: ClientRequest };
        if (request.getHeader("host") !== upstream) return;
        const span: (typeof outbound)[number] = {
            op: String(request.getHeader("idempotency-key")),
            start: performance.now(),
        };
        outbound.push(span);
        request.once("response", (response) => {
            response.once("close", () => {
                span.complete = response.complete;
                span.end = performance.now();
            });
        });
        request.once("close", () => {
            span.end ??= performance.now();
        });
    };
    requests.subscribe(countExit);
    t.after(() => {
        requests.unsubscribe(countExit);
    });
    const server = await listen({
        database: () => db,
        ready: db.ready,
        port: 0,
        log: () => {},
    });
    cleanup.push(server.stop);
    const origin = "http://127.0.0.1:" + server.port;
    const people = await peopleAt(origin);
    const { a, b, workspaceId, projectId } = people;
    const restore = process.env.SIDDHI_TRIAL_CASE
        ? null
        : await beginClosure(t, db, {
              ...people,
              api: {
                  origin,
                  stop: server.stop,
                  client: () => browserClient(origin),
              },
          });
    const ai = "/workspaces/" + workspaceId + "/ai";
    const directory = async () => modelDirectory.parse(await a.read(ai));
    const control = async (enabled: boolean) =>
        a.write(ai + "/control", {
            operationId: id(),
            generation: (await directory()).generation,
            enabled,
        });
    const { id: providerId } = await a.write(ai + "/providers", {
        providerId: null,
        revision: 0,
        operationId: id(),
        baseUrl: modelOrigin + "/v1",
        name: "隔离推理服务",
        protocol: "openai",
        enabled: true,
        anonymous: true,
    });
    const yes = { supported: true, source: "manual" };
    const unknown = { supported: null, source: "unknown" };
    const { id: modelId } = await a.write(ai + "/models", {
        providerId,
        providerRevision: 1,
        modelId: null,
        revision: 0,
        operationId: id(),
        name: "siddhi-qa",
        displayName: "本地 Qwen",
        enabled: true,
        isDefault: true,
        inputMicrosPerMillion: 0,
        outputMicrosPerMillion: 0,
        info: {
            text: yes,
            tools: yes,
            vision: unknown,
            image: unknown,
            contextTokens: 16384,
            contextSource: "manual",
        },
    });
    await a.write(ai + "/origins", {
        operationId: id(),
        kind: "loopback",
        purpose: "generation",
        origin: modelOrigin,
        plaintext: true,
        allow: true,
    });
    await control(true);
    await a.write("/workspaces/" + workspaceId + "/execution/capabilities", {
        operationId: id(),
        capability: softwareCapability,
    });
    const browser = await chromium.launch();
    cleanup.push(() => browser.close());
    const page = await browser.newPage({
        viewport: { width: 1350, height: 980 },
    });
    await page.route("**/*", (route) =>
        new URL(route.request().url()).origin === origin
            ? route.continue()
            : route.abort(),
    );
    page.setDefaultTimeout(15000);
    const button = (name: string) =>
        page.getByRole("button", { name, exact: true });
    await page.goto(origin);
    await page.getByLabel("账号名").fill("甲");
    await page.getByLabel(/口令/).fill(samplePassword);
    await button("登录").click();
    await expect(button("记一件事")).toBeVisible();
    const editor = await browser.newPage({
        viewport: { width: 1280, height: 950 },
    });
    await editor.route("**/*", (route) =>
        new URL(route.request().url()).origin === origin
            ? route.continue()
            : route.abort(),
    );
    editor.setDefaultTimeout(15000);
    await editor.goto(origin);
    await editor.getByLabel("账号名").fill("乙");
    await editor.getByLabel(/口令/).fill(samplePassword);
    await editor.getByRole("button", { name: "登录", exact: true }).click();
    await expect(
        editor.getByRole("button", { name: "记一件事", exact: true }),
    ).toBeVisible();
    async function agree(flow: Awaited<ReturnType<typeof selection>>) {
        await flow.send(b, {
            type: "answer",
            questionId: flow.questionId,
            body: "恢复时先查回执，保留未送出的编辑。",
        });
        await flow.send(a, flow.decision());
        const draft = await flow.send(a, {
            ...flow.proposal(),
            scope: "修复 src/save.ts 中的 recover，验证保存恢复及撤权场景",
            exclusions: "不改接口、类型、测试和其他文件，不合并或发布",
        });
        const agreementId = draft.agreements.at(-1)!.id;
        await flow.send(a, { type: "requestConfirmation", agreementId });
        await flow.send(a, { type: "activate", agreementId });
        return flow.send(a, { type: "assign", assigneeId: people.executorId });
    }
    const delivered: {
        git: string;
        commit: string;
        digest: string;
        pr: boolean;
    }[] = [];
    const ledger = async () =>
        accountView.parse(
            await a.read(
                "/workspaces/" +
                    workspaceId +
                    "/metering?projectId=" +
                    projectId,
            ),
        ).orders;
    if (delegated) {
        await delegationTrial(t, {
            people,
            remote: sample.remote,
            origin,
            output,
            modelId,
            page,
            outbound,
        });
        await control(false);
        assert.equal((await ledger()).length, outbound.length);
        return;
    }
    async function exercise(sampleCase: (typeof cases)[number]) {
        const pr = sampleCase === "codex";
        const decline = sampleCase === "decline";
        const revoke = sampleCase === "revoke";
        const shutdown = sampleCase === "shutdown";
        const taking = sampleCase === "takeback" || revoke || shutdown;
        const before = outbound.length;
        let cutoff: number | undefined;
        const executor = pr ? "codex" : "omp";
        const started = new Date().toISOString();
        const flow = await selection(
            people,
            "恢复中断的文档保存 · " + sampleCase,
        );
        const item = await agree(flow);
        const git = flow.path + "/git";
        const execution = flow.path + "/execution";
        const path = flow.path + "/approvals";
        const overview = async () =>
            executionOverview.parse(await a.read(execution));
        const snapshot = async () => gitOverview.parse(await a.read(git));
        const approvals = async () =>
            approvalList.parse(await a.read(path)).approvals;
        await a.write(git + "/checkouts", {
            operationId: id(),
            revision: item.revision,
            repository: pr ? remote : sample.remote,
            ref: "main",
            paths: { allow: ["src/save.ts"], deny: [] },
        });
        const [checkout] = (await snapshot()).checkouts;
        assert.equal(checkout.baseline, baseline);
        const startDraft = async () => {
            const base = await readFile(
                join(sample.source, "src/save.ts"),
                "utf8",
            );
            const edit = base.replace(
                "    const id = await api.create(session.operation, session.submitted);",
                receiptLookup,
            );
            assert.notEqual(edit, base);
            const { id: revisionId } = await a.write(git + "/revisions", {
                operationId: id(),
                revision: item.revision,
                checkoutId: checkout.id,
                baseline,
                patch: savePatch(base, edit),
            });
            const [half] = gitOverview.parse(await b.read(git)).revisions;
            assert.equal(half.id, revisionId);
            assert.equal(half.actorId, people.owner.user!.id);
            assert.equal(half.commit, null);
            assert.equal(applyPatch(base, half.patch), edit);
            assert.equal((await flow.read()).candidateId, null);
            await writeFile(join(output, "takeback-initial.patch"), half.patch);
            return half;
        };
        const partial =
            sampleCase === "takeback" ? await startDraft() : undefined;
        const instruction = partial
            ? [
                  "Continue a human's uncommitted change in src/save.ts. Read the file. Return the full updated file with one write.",
                  "The patch below is mandatory input. Preserve every changed line exactly. Do not modify exported types, signature, comments or the denied branch.",
                  partial.patch,
                  "In addition to the patch, immediately before the final saved return, compare session.draft with session.submitted. When different, return conflict with document and draft: session.draft. Otherwise return saved as before. Do not change any other behavior.",
              ].join("\n")
            : pr
              ? prTask
              : task;
        await page.goto(origin + flow.path);
        await page.getByText("行动与运行", { exact: true }).click();
        await button("托管代码修订").click();
        const dlg = page.getByRole("dialog");
        await dlg.getByLabel("行动名称").fill("修复保存回执与权限复核");
        await dlg.getByLabel("任务说明").fill(instruction);
        await dlg
            .getByLabel("停止条件")
            .fill(
                "Stop after one successful write. Do not run tests or shell commands.",
            );
        await dlg.locator('select[name="executor"]').selectOption(executor);
        await dlg.getByLabel("免费模型").selectOption(modelId);
        await dlg.getByLabel("已检出的 Git 基线").selectOption(checkout.id);
        await dlg
            .locator('select[name="delivery"]')
            .selectOption(pr ? "pull_request" : "patch");
        await dlg.locator('[name="allow"]').fill("src/save.ts");
        await dlg.locator('[name="readOnly"]').fill("test/recovery.ts");
        await dlg.locator('[name="calls"]').fill("4");
        await dlg.locator('[name="output"]').fill("2048");
        await button("核对委托范围").click();
        await expect(button("确认委托")).toBeVisible();
        await dlg.screenshot({ path: join(output, sampleCase + "-scope.png") });
        const response = page.waitForResponse(
            (res) =>
                res.url().endsWith("/execution/hosted") &&
                res.request().method() === "POST",
        );
        await button("确认委托").click();
        const dispatch = await response;
        if (!dispatch.ok())
            assert.fail("Dispatch " + (await dispatch.json()).error.code);
        const config =
            executor === "omp" ? "SIDDHI_OMP_BINARY" : "SIDDHI_CODEX_BINARY";
        const binary = process.env[config]!;
        delete process.env[config];
        try {
            const original = dispatch.request().postDataJSON();
            assert.deepEqual(
                await a.write(execution + "/hosted", original),
                await dispatch.json(),
            );
            assert.equal(
                (
                    await a.post(execution + "/hosted", {
                        ...original,
                        title: "与原始委托不符",
                    })
                ).status,
                409,
            );
        } finally {
            process.env[config] = binary;
        }
        const current = async () => (await overview()).actions[0].runs[0];
        const first = await current();
        if (partial)
            assert.equal((await overview()).actions[0].plan?.task, instruction);
        const commands = execution + "/runs/" + first.id + "/commands";
        let lastState = "",
            answered = 0,
            requestedStop = false;
        const expected = pr ? ["model", "push", "pull_request"] : ["model"];
        const granted: string[] = [];
        for (;;) {
            await delay(250);
            const run = await current();
            if (lastState !== run.state) {
                console.log(sampleCase, run.state, run.id, run.sequence);
                lastState = run.state;
            }
            if (
                !["claimed", "running", "waiting", "stopping"].includes(
                    run.state,
                )
            )
                break;
            if (
                revoke &&
                requestedStop &&
                run.state === "stopping" &&
                run.events.some((e) => e.isolated && e.kind === "progress")
            )
                break;
            const pending = (await approvals()).find(
                (p) => p.state === "pending",
            );
            if (pending) {
                const { bounds } = pending;
                assert.equal(bounds.runId, run.id);
                assert.equal(bounds.action, expected[granted.length]);
                assert.equal(bounds.maxMicros, 0);
                assert.equal(
                    bounds.target,
                    bounds.action === "model" ? providerId : remote,
                );
                await a.write(path + "/decisions", {
                    operationId: id(),
                    approvalId: pending.id,
                    bounds,
                    allow: true,
                    reason: "批准本次隔离验证的指定操作",
                });
                granted.push(bounds.action);
                console.log(sampleCase, "approved", bounds.action);
            }
            if (run.state === "waiting" && !run.answered) {
                const question = run.events.findLast(
                    (e) => e.kind === "ask",
                )?.payload;
                assert.ok(
                    question &&
                        "body" in question &&
                        question.body.startsWith('写入文件 "src/save.ts"'),
                );
                if (partial)
                    assert.ok(
                        question.body.includes(receiptLookup),
                        "不得覆盖先前的人工修改",
                    );
                assert.equal(answered, 0, "unexpected duplicate write");
                await a.write(commands, {
                    type: "answer",
                    revision: run.revision,
                    operationId: id(),
                    reason: decline ? "拒绝" : "批准",
                });
                answered++;
            }
            if (
                taking &&
                !requestedStop &&
                run.state === "running" &&
                answered &&
                outbound.length >= before + 2
            ) {
                const inFlight = outbound[before + 1];
                assert.equal(inFlight.end, undefined);
                cutoff = performance.now();
                if (shutdown) await control(false);
                else if (revoke)
                    await a.write(
                        "/workspaces/" +
                            workspaceId +
                            "/execution/nodes/" +
                            run.nodeId +
                            "/disable",
                        { operationId: id() },
                    );
                else
                    await a.write(commands, {
                        type: "takeback",
                        revision: run.revision,
                        operationId: id(),
                        reason: "停止推理，由负责人接回",
                    });
                requestedStop = true;
            }
        }
        const finished = await current();
        const orders = (await ledger())
            .filter((o) => o.runId === finished.id)
            .map(({ state, usage, actualMicros }) => ({
                state,
                usage,
                actualMicros,
            }));
        console.log(
            sampleCase,
            JSON.stringify({
                orders,
                events: finished.events.map((e) => e.kind),
                last: finished.events
                    .filter((e) => e.kind === "fail" || e.kind === "stopped")
                    .map((e) => e.payload),
            }),
        );
        assert.deepEqual(granted, expected);
        assert.equal(answered, 1);
        const history = (await approvals()).map((p) => ({
            action: p.bounds.action,
            state: p.state,
        }));
        assert.ok(history.every((a) => a.state === "consumed"));
        const proof = {
            sampleCase,
            runId: finished.id,
            started,
            ended: new Date().toISOString(),
            baseline,
            original,
            orders,
            history,
            state: finished.state,
        };
        const captured = await snapshot();
        const records = (await ledger()).filter((o) => o.runId === finished.id);
        assert.deepEqual(
            records.map((o) => o.operationId).sort(),
            outbound
                .slice(before)
                .map((r) => r.op)
                .sort(),
        );
        if (decline) {
            assert.equal(finished.state, "failed");
            assert.ok(!finished.events.some((e) => e.kind === "continue"));
            assert.equal(captured.revisions.length, 0);
            await writeFile(
                join(output, "decline.json"),
                JSON.stringify({ ...proof, resumed: false }, null, 2) + "\n",
            );
            return;
        }
        if (taking) {
            assert.ok(requestedStop);
            if (revoke) assert.equal(finished.state, "stopping");
            else assert.ok(["review", "stopped"].includes(finished.state));
            const checkpoint = finished.events.find(
                (e) =>
                    e.isolated &&
                    "patch" in e.payload &&
                    e.payload.patch?.includes("src/save.ts"),
            );
            assert.ok(
                checkpoint &&
                    "patch" in checkpoint.payload &&
                    checkpoint.payload.patch,
            );
            assert.deepEqual(captured.revisions, partial ? [partial] : []);
            if (revoke || shutdown) {
                if (shutdown) {
                    assert.equal((await directory()).enabled, false);
                    await control(true);
                    assert.equal(outbound.length, before + 2);
                    const live = outbound[before + 1];
                    assert.ok(
                        cutoff &&
                            live.start <= cutoff &&
                            live.end &&
                            live.end >= cutoff &&
                            live.complete !== true,
                    );
                    assert.equal(
                        records.find((o) => o.operationId === live.op)?.state,
                        "unknown",
                    );
                }
                await writeFile(
                    join(output, sampleCase + ".json"),
                    JSON.stringify(
                        {
                            ...proof,
                            isolatedPatch: true,
                            stopUnconfirmed: revoke,
                            interruption: {
                                call: outbound[before + 1],
                                cutoff,
                                closedDuringCall: shutdown,
                            },
                        },
                        null,
                        2,
                    ) + "\n",
                );
                return;
            }
            assert.ok(partial);
            const originalPatch = checkpoint.payload.patch;
            const baseText = await readFile(
                join(sample.source, "src/save.ts"),
                "utf8",
            );
            const handoff = applyPatch(baseText, originalPatch);
            assert.ok(handoff);
            assert.ok(handoff.includes(receiptLookup));
            assert.notEqual(handoff, applyPatch(baseText, partial.patch));
            const continued = handoff
                .replaceAll("session.draft", "draft")
                .replace(
                    "Promise<Result> {\n",
                    "Promise<Result> {\n    const { draft } = session;\n",
                );
            assert.notEqual(continued, handoff);
            assert.ok(
                continued.includes("const { draft } = session;") &&
                    continued.includes(receiptLookup),
            );
            const patch = savePatch(baseText, continued);
            const { id: manualId } = await b.write(git + "/revisions", {
                operationId: id(),
                revision: item.revision,
                checkoutId: checkout.id,
                baseline,
                patch,
            });
            const [manual] = (await snapshot()).revisions;
            assert.equal(manual.id, manualId);
            assert.equal(manual.actorId, people.executorId);
            assert.notEqual(manual.actorId, partial.actorId);
            assert.equal(manual.commit, null);
            assert.equal(applyPatch(baseText, manual.patch), continued);
            const verified = await inspectHostedPatch(
                checkout,
                checkout.paths,
                manual.patch,
            );
            assert.equal(verified.digest, manual.digest);
            const { checks } = await withCandidate(
                checkout,
                { ...manual, commit: verified.commit },
                (cwd, sha) => verify(root, cwd, sha, publicApi),
            );
            const edited = await flow.send(b, {
                ...flow.candidate(
                    "先核对原操作，接回后由责任人继续修复保存恢复流程。",
                ),
                gitRevisionId: manualId,
            });
            const candidate = edited.candidates.at(-1)!;
            assert.equal(candidate.git?.id, manualId);
            assert.equal(candidate.git?.digest, manual.digest);
            const decisionId = item.questions[0].decisions.at(-1)!.id;
            assert.equal(candidate.implementations[0].decisionId, decisionId);
            const lateId = id();
            const action = (await overview()).actions[0];
            const receipt = await executionTransaction(db.pool, async (c) =>
                sendEvent(c, await liveNode(c, finished.nodeId), {
                    type: "submit",
                    itemId: item.id,
                    agreementId: item.agreementId!,
                    actionId: action.id,
                    runId: finished.id,
                    generation: finished.generation,
                    authGeneration: first.authGeneration,
                    sequence: finished.sequence + 1,
                    eventId: lateId,
                    body: "接回后才送达的旧结果",
                    implementations: [],
                    attachmentIds: [],
                }),
            );
            assert.equal(receipt.isolated, true);
            assert.deepEqual(await flow.read(), edited);
            assert.deepEqual((await snapshot()).revisions, [manual, partial]);
            const reloaded = await current();
            assert.deepEqual(
                reloaded.events.find((e) => e.id === checkpoint.id),
                checkpoint,
            );
            assert.ok(
                reloaded.events.some(
                    (e) =>
                        e.kind === "submit" &&
                        e.isolated &&
                        "eventId" in e.payload &&
                        e.payload.eventId === lateId,
                ),
            );
            await writeFile(
                join(output, "takeback-checkpoint.patch"),
                originalPatch,
            );
            await writeFile(
                join(output, "takeback-manual.patch"),
                manual.patch,
            );
            await writeFile(
                join(output, sampleCase + ".json"),
                JSON.stringify(
                    {
                        ...proof,
                        isolatedPatch: true,
                        isolatedLateSubmit: true,
                        retainedManualEdit: true,
                        priorRevisionId: partial.id,
                        priorAuthor: partial.actorId,
                        priorDigest: partial.digest,
                        priorCommit: partial.commit,
                        issuedTaskDigest: hash("sha256", instruction),
                        manualAuthor: manual.actorId,
                        manualCommit: manual.commit,
                        decisionId,
                        verificationCommit: verified.commit,
                        checks,
                        checkpointId: checkpoint.id,
                        checkpointDigest: hash("sha256", originalPatch),
                        manualCandidateId: candidate.id,
                        manualRevisionId: manual.id,
                        manualDigest: manual.digest,
                        lateEventId: lateId,
                        interruption: { call: outbound[before + 1], cutoff },
                        verifiedAt: new Date().toISOString(),
                    },
                    null,
                    2,
                ) + "\n",
            );
            return;
        }
        assert.equal(finished.state, "submitted");
        assert.ok(
            orders.length >= 2 &&
                orders.every(
                    (o) =>
                        o.state === "settled" &&
                        o.usage &&
                        o.actualMicros === 0,
                ),
        );
        const [revision] = captured.revisions;
        assert.ok(revision.commit);
        assert.deepEqual(revision.files, [
            { path: "src/save.ts", status: "M" },
        ]);
        await writeFile(join(output, sampleCase + ".patch"), revision.patch);
        const { checks } = await withCandidate(checkout, revision, (cwd, sha) =>
            verify(root, cwd, sha, publicApi),
        );
        assert.equal(captured.pushes.length, pr ? 1 : 0);
        assert.equal(captured.requests.length, pr ? 1 : 0);
        if (pr) {
            assert.equal(captured.requests[0].headSha, revision.commit);
            assert.equal(captured.pushes[0].commit, revision.commit);
        }
        await editor.goto(origin + flow.path);
        await editor.getByText("行动与运行", { exact: true }).click();
        await editor
            .getByRole("button", { name: "采纳为候选", exact: true })
            .click();
        const adopt = editor.getByRole("dialog");
        const location = "src/save.ts\nrecover";
        await adopt.getByLabel("改动位置 1").fill(location);
        await adopt
            .getByLabel("落地证据 1")
            .fill(revision.commit + " · 独立检出通过 AC1、AC2、AC3 共七例");
        await adopt.screenshot({
            path: join(output, sampleCase + "-adopt.png"),
        });
        const responseAdopt = editor.waitForResponse(
            (r) =>
                r.url().endsWith("/adopt") && r.request().method() === "POST",
        );
        await adopt.getByRole("button", { name: "确认采纳为候选" }).click();
        assert.ok((await responseAdopt).ok());
        const accepted = (await flow.read()).candidates.at(-1)!;
        assert.equal(accepted.git?.id, revision.id);
        assert.equal(accepted.implementations.length, 1);
        assert.equal(accepted.implementations[0].change, location);
        if (pr)
            await a.write(git + "/ci", {
                operationId: id(),
                revisionId: revision.id,
                commit: revision.commit,
                name: "独立检出验证 AC1～AC3",
                externalId: finished.id,
                status: "passed",
                url: remote.slice(0, -4) + "/commit/" + revision.commit,
            });
        delivered.push({
            git,
            commit: revision.commit,
            digest: revision.digest,
            pr,
        });
        await writeFile(
            join(output, sampleCase + ".json"),
            JSON.stringify(
                {
                    ...proof,
                    checks,
                    publicApiUnchanged: true,
                    adoptedWithDecision: true,
                    commit: revision.commit,
                    digest: revision.digest,
                    pushes: captured.pushes.length,
                    requests: captured.requests.length,
                    prHead: captured.requests[0]?.headSha,
                },
                null,
                2,
            ) + "\n",
        );
        console.log(sampleCase, revision.commit, checks);
    }
    // One rejected candidate must fail the lab without masking the other
    // executor's results or preventing the joint shutdown/recovery check.
    for (const sampleCase of selected)
        await t.test(sampleCase, () => exercise(sampleCase));
    await control(false);
    const closedAt = outbound.length;
    const count = (await ledger()).length;
    const manual = await selection(people, "关闭 AI 后使用人工检出");
    const item = await agree(manual);
    await a.write(manual.path + "/git/checkouts", {
        operationId: id(),
        revision: item.revision,
        repository: sample.remote,
        ref: "main",
        paths: { allow: ["src/save.ts"], deny: [] },
    });
    assert.equal(
        gitOverview.parse(await a.read(manual.path + "/git")).checkouts[0]
            .baseline,
        baseline,
    );
    for (const { git, commit, digest, pr } of delivered) {
        const after = gitOverview.parse(await b.read(git));
        assert.equal(
            after.revisions.find((r) => r.commit === commit)?.digest,
            digest,
        );
        if (pr)
            assert.equal(
                after.ci.find((r) => r.commit === commit)?.status,
                "passed",
            );
    }
    const orders = await ledger();
    assert.equal(orders.length, count);
    assert.equal(outbound.length, closedAt);
    assert.equal(outbound.length, count);
    if (restore) {
        const recovery = await restore(orders);
        assert.equal(outbound.length, closedAt);
        await writeFile(
            join(output, "combined.json"),
            JSON.stringify(
                {
                    ...recovery,
                    outbound: outbound.length,
                    afterClose: 0,
                    manualCheckout: baseline,
                    historicalDiffs: delivered.length,
                    historicalCI: delivered.filter((d) => d.pr).length,
                },
                null,
                2,
            ) + "\n",
        );
    }
});

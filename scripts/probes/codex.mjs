// Offline transport probe only. No upstream, credentials or inference.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";

assert(process.argv[2], "Pass the isolated @openai/codex executable");
const cli = resolve(process.argv[2]);
const root = mkdtempSync(`${tmpdir()}/codex-probe-`);
const cwd = join(root, "sample");
const env = {
    HOME: root,
    CODEX_HOME: join(root, ".codex"),
    TMPDIR: join(root, "tmp"),
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    GIT_CONFIG_NOSYSTEM: "1",
    PROBE_TOKEN: "offline-only",
    NO_PROXY: "127.0.0.1",
    HTTP_PROXY: "http://127.0.0.1:1",
    HTTPS_PROXY: "http://127.0.0.1:1",
};
const run = (bin, ...args) =>
    execFileSync(bin, args, { cwd, env, encoding: "utf8" }).trim();
const git = (...args) => run("git", ...args);
const file = join(cwd, "sample.txt");
const command = "printf 'after\\n' > sample.txt";
let mode;
let calls = 0;
let held;
const failure = Promise.withResolvers();
const server = createServer((req, res) =>
    respond(req, res).catch(failure.reject),
);
async function respond(req, res) {
    if (
        req.method !== "POST" ||
        req.url !== "/v1/responses" ||
        req.headers.authorization !== `Bearer ${env.PROBE_TOKEN}`
    ) {
        throw Error("unexpected loopback request");
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const { model, tools } = JSON.parse(body);
    assert.equal(model, "gpt-5.2");
    calls++;
    console.log("POST /v1/responses", calls, mode);
    if (mode === "closed") {
        res.writeHead(403, { "content-type": "application/json" }).end(
            '{"error":{"message":"offline gate closed"}}',
        );
        return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const emit = (type, data) =>
        res.write(
            `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`,
        );
    const id = `resp_${calls}`;
    emit("response.created", { response: { id } });
    if (mode === "hold") {
        held({ disconnected: once(res, "close") });
        return;
    }
    if (mode === "patch") {
        assert(tools.some((t) => t.name === "exec_command"));
        mode = "finish";
        emit("response.output_item.done", {
            item: {
                type: "function_call",
                id: `fc_${calls}`,
                name: "exec_command",
                call_id: `call_${calls}`,
                arguments: JSON.stringify({
                    cmd: command,
                    login: false,
                    sandbox_permissions: "require_escalated",
                    justification: "Edit sample.txt?",
                }),
            },
        });
    } else {
        emit("response.output_item.done", {
            item: {
                type: "message",
                id: `msg_${calls}`,
                role: "assistant",
                content: [{ type: "output_text", text: "offline" }],
            },
        });
    }
    emit("response.completed", { response: { id, status: "completed" } });
    res.end();
}

let child;
let exited;
let sequence = 0;
async function connect() {
    child = spawn(
        cli,
        ["app-server", "--stdio", "--forced-login-method", "api"],
        { cwd, env, detached: true },
    );
    exited = once(child, "close");
    child.stderr.resume();
    child.stdin.on("error", failure.reject);
    const lines = createInterface({ input: child.stdout });
    const inbox = [];
    const pending = [];
    lines.on("line", (line) => {
        const message = JSON.parse(line);
        const index = pending.findIndex((waiter) => waiter.match(message));
        if (index < 0) inbox.push(message);
        else pending.splice(index, 1)[0].resolve(message);
    });
    const wait = (match) => {
        const index = inbox.findIndex(match);
        if (index >= 0) return Promise.resolve(inbox.splice(index, 1)[0]);
        return new Promise((resolve) => pending.push({ match, resolve }));
    };
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const rpc = async (method, params) => {
        const id = ++sequence;
        send({ method, id, params });
        const reply = await wait((msg) => !msg.method && msg.id === id);
        assert(
            !reply.error,
            `${method}: ${reply.error?.code} ${reply.error?.message}`,
        );
        return reply.result;
    };
    await rpc("initialize", {
        clientInfo: { name: "siddhi_probe", version: "1" },
    });
    send({ method: "initialized" });
    return { rpc, send, wait };
}
async function disconnect() {
    child.stdin.end();
    const [code] = await exited;
    child = undefined;
    assert.equal(code, 0);
}

async function probe() {
    for (const dir of [cwd, env.CODEX_HOME, env.TMPDIR]) mkdirSync(dir);
    const version = run(cli, "--version");
    console.log(version, process.version, git("--version"));
    assert.equal(version, "codex-cli 0.180.0");
    git("init", "-q");
    writeFileSync(file, "before\n");
    git("add", "sample.txt");
    git(
        "-c",
        "user.name=Probe",
        "-c",
        "user.email=probe@example.invalid",
        "commit",
        "-qm",
        "baseline",
    );
    const base = git("rev-parse", "HEAD");
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    writeFileSync(
        join(env.CODEX_HOME, "config.toml"),
        `
model = "gpt-5.2"
model_provider = "loopback"
check_for_update_on_startup = false
web_search = "disabled"
[model_providers.loopback]
name = "Offline"
base_url = "http://127.0.0.1:${server.address().port}/v1"
env_key = "PROBE_TOKEN"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
`,
    );
    let client = await connect();
    const settings = {
        cwd,
        approvalPolicy: "on-request",
        sandbox: "read-only",
        modelProvider: "loopback",
    };
    const { thread } = await client.rpc("thread/start", settings);
    const threadId = thread.id;
    assert(threadId);
    // Local admission rule for this offline test, not a capability of Codex.
    const start = async (text, auth = "loopback", budget = 0) => {
        if (auth !== "loopback" || budget !== 0)
            throw Error("unsupported dispatch");
        const { turn } = await client.rpc("turn/start", {
            threadId,
            input: [{ type: "text", text }],
        });
        return turn.id;
    };
    const cursor = sequence;
    await assert.rejects(
        start("Subscription", "subscription"),
        /unsupported dispatch/,
    );
    await assert.rejects(start("Paid", "loopback", 1), /unsupported dispatch/);
    assert.equal(sequence, cursor);
    assert.equal(calls, 0);
    console.log("subscription / paid denied before turn/start");
    const end = async (id, status) => {
        const { params } = await client.wait(
            (m) => m.method === "turn/completed" && m.params.turn.id === id,
        );
        assert.equal(params.turn.status, status);
        console.log("turn/completed", status);
    };
    for (const decision of ["decline", "accept"]) {
        mode = "patch";
        const turnId = await start("Change before to after in sample.txt");
        const approval = await client.wait(
            (m) => m.method === "item/commandExecution/requestApproval",
        );
        const { itemId } = approval.params;
        assert.equal(approval.params.threadId, threadId);
        assert.equal(approval.params.turnId, turnId);
        assert.equal(
            approval.params.command,
            `/bin/bash -c ${JSON.stringify(command)}`,
        );
        assert.equal(approval.params.cwd, cwd);
        assert.equal(readFileSync(file, "utf8"), "before\n");
        client.send({ id: approval.id, result: { decision } });
        const done = await client.wait(
            (m) => m.method === "item/completed" && m.params.item.id === itemId,
        );
        console.log("commandExecution", decision, done.params.item.status);
        assert.equal(
            done.params.item.status,
            decision === "accept" ? "completed" : "declined",
        );
        await end(turnId, "completed");
        assert.equal(
            readFileSync(file, "utf8"),
            decision === "accept" ? "after\n" : "before\n",
        );
    }
    const diff = () => git("diff", "--binary", base, "--");
    const saved = diff();
    assert(saved.includes("-before\n+after"));
    mode = "hold";
    const active = new Promise((resolve) => {
        held = resolve;
    });
    const turnId = await start("Wait");
    const { disconnected } = await active;
    assert.deepEqual(
        await client.rpc("turn/interrupt", { threadId, turnId }),
        {},
    );
    await end(turnId, "interrupted");
    await disconnected;
    await disconnect();
    client = await connect();
    const resumed = await client.rpc("thread/resume", {
        ...settings,
        threadId,
    });
    assert.equal(resumed.thread.id, threadId);
    console.log(
        "thread/resume",
        resumed.thread.turns.map((turn) => turn.status),
    );
    assert(resumed.thread.turns.some((turn) => turn.id === turnId));
    assert.equal(diff(), saved);
    assert.equal(git("status", "--porcelain"), "M sample.txt");
    console.log(saved);
    mode = "closed";
    const before = calls;
    await end(await start("Closed gate"), "failed");
    assert.equal(calls, before + 1);
    assert.equal(calls, 6);
    await disconnect();
}

let timer;
try {
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error("probe timeout")), 15000);
    });
    await Promise.race([probe(), timeout, failure.promise]);
} finally {
    clearTimeout(timer);
    if (child && child.exitCode === null && child.signalCode === null) {
        process.kill(-child.pid, "SIGKILL");
        await exited;
    }
    server.close();
    server.closeAllConnections();
    rmSync(root, { recursive: true, force: true });
}

// Protocol only: no inference. Fixed Chat Completions frames drive the installed omp.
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
import { createInterface } from "node:readline";

const root = mkdtempSync(`${tmpdir()}/siddhi-omp-`);
const cwd = `${root}/tree`;
const agent = `${root}/.omp/agent`;
const file = `${cwd}/sample.txt`;
const env = {
    HOME: root,
    TMPDIR: root,
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: "1",
};
const run = (cmd, ...args) =>
    execFileSync(cmd, args, { cwd, env, encoding: "utf8" }).trim();
const git = (...args) => run("git", ...args);
const sample = () => readFileSync(file, "utf8");
const writes = new Map([
    [1, "denied\n"],
    [2, "approved\n"],
    [5, "pending\n"],
]);
const argsFor = (n) => ({
    i: "Writing sample",
    path: "sample.txt",
    content: writes.get(n),
});
let calls = 0;
let auxiliary = 0;
let heldClosed = false;
let child;
let closed;
let failure;
let timer;

function killGroup() {
    if (child?.pid && child.exitCode === null && child.signalCode === null)
        process.kill(-child.pid, "SIGKILL");
}
function stop(error) {
    failure ??= error;
    killGroup();
}
function send(id, type, data = {}) {
    child.stdin.write(`${JSON.stringify({ id, type, ...data })}\n`);
}

async function transport(req, res) {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions")
        return res.writeHead(404).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    const { model, stream, messages, tools } = JSON.parse(body);
    assert.equal(model, "fixture");
    assert.equal(stream, true);
    const block = () =>
        res
            .writeHead(403, { "Content-Type": "application/json" })
            .end('{"error":{"message":"blocked"}}');
    // omp also probes the endpoint with tool-free arithmetic prompts.
    if (!tools) {
        assert.match(messages.at(-1).content, /^What is 17 times 23\?/);
        auxiliary++;
        return block();
    }
    assert.deepEqual(
        tools.map((t) => t.function.name),
        ["write"],
    );
    console.log(
        "POST /v1/chat/completions",
        ++calls,
        model,
        messages.at(-1).role,
    );
    if (calls === 3) {
        res.on("close", () => {
            heldClosed = true;
        });
        send("stop", "abort");
        return;
    }
    if (calls === 4) return block();
    assert.ok(writes.has(calls));
    const call = {
        index: 0,
        id: `write${calls}`,
        type: "function",
        function: { name: "write", arguments: JSON.stringify(argsFor(calls)) },
    };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    function frame(delta, finishReason) {
        const chunk = {
            id: `chatcmpl-${calls}`,
            model,
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta, finish_reason: finishReason }],
        };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    frame({ role: "assistant", tool_calls: [call] }, null);
    frame({}, "tool_calls");
    res.end("data: [DONE]\n\n");
}
const server = createServer((req, res) => transport(req, res).catch(stop));

try {
    mkdirSync(cwd);
    mkdirSync(agent, { recursive: true });
    console.log(process.version, run("omp", "--version"), git("--version"));
    git("init", "-q");
    writeFileSync(file, "base\n");
    git("add", "sample.txt");
    git(
        "-c",
        "user.name=Probe",
        "-c",
        "user.email=probe@example.invalid",
        "commit",
        "-qm",
        "base",
    );
    const baseline = git("rev-parse", "HEAD");
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    writeFileSync(
        `${agent}/models.yml`,
        `providers:
  localprobe:
    baseUrl: http://127.0.0.1:${server.address().port}/v1
    api: openai-completions
    auth: none
    models:
      - id: fixture
`,
    );
    child = spawn(
        "omp",
        [
            "--mode",
            "rpc",
            "--no-session",
            "--untrusted-project",
            "--cwd",
            cwd,
            "--offline",
            "--no-tools",
            "--tools",
            "write",
            "--no-title",
            "--approval-mode",
            "always-ask",
            "--model",
            "localprobe/fixture",
            "--system-prompt",
            "Protocol test only.",
        ],
        { cwd: root, env, detached: true },
    );
    closed = once(child, "close");
    child.stderr.resume();
    child.stdin.on("error", stop);
    timer = setTimeout(() => stop(new Error("RPC timeout")), 15000);
    const responses = new Set();
    const completed = [];
    let pending;
    let disconnected = false;
    for await (const line of createInterface({ input: child.stdout })) {
        const f = JSON.parse(line);
        switch (f.type) {
            case "ready":
                assert.equal(f.protocolVersion, 1);
                console.log("ready v1");
                send("p", "prompt", { message: "Exercise writes." });
                break;
            case "response":
                assert.equal(f.success, true);
                console.log(f.id, f.command, "accepted");
                responses.add(f.id);
                break;
            case "tool_execution_start":
                assert.equal(f.toolName, "write");
                assert.equal(f.toolCallId, `write${calls}`);
                assert.deepEqual(f.args, argsFor(calls));
                pending = f.toolCallId;
                break;
            case "extension_ui_request": {
                if (!f.approval) break;
                assert.equal(f.method, "select");
                assert.equal(f.toolCallId, pending);
                assert.equal(sample(), calls === 5 ? "approved\n" : "base\n");
                if (calls === 5) {
                    console.log(pending, "disconnect before approval");
                    disconnected = true;
                    killGroup();
                    break;
                }
                const value = calls === 2 ? "Approve" : "Deny";
                assert.ok(f.options.includes(value));
                console.log(pending, value);
                send(f.id, "extension_ui_response", { value });
                break;
            }
            case "tool_execution_end":
                assert.equal(f.toolCallId, pending);
                assert.equal(f.isError, calls === 1);
                assert.equal(sample(), calls === 1 ? "base\n" : "approved\n");
                console.log(
                    pending,
                    "isError",
                    f.isError,
                    "file",
                    sample().trim(),
                );
                completed.push(pending);
                pending = undefined;
                break;
            case "prompt_result":
                console.log(f.id, f.status, f.error?.httpStatus ?? "");
                if (f.id === "p") {
                    assert.equal(f.status, "aborted");
                    send("blocked", "prompt", { message: "Check refusal." });
                } else {
                    assert.equal(f.id, "blocked");
                    assert.equal(f.status, "error");
                    assert.equal(f.error.httpStatus, 403);
                    send("drop", "prompt", {
                        message: "Disconnect while pending.",
                    });
                }
                break;
        }
    }
    const exit = await closed;
    if (failure) throw failure;
    assert.deepEqual(exit, [null, "SIGKILL"]);
    assert.ok(disconnected && heldClosed);
    assert.deepEqual(responses, new Set(["p", "stop", "blocked", "drop"]));
    assert.deepEqual(completed, ["write1", "write2"]);
    assert.equal(git("status", "--porcelain"), "M sample.txt");
    assert.equal(sample(), "approved\n");
    const diff = git("diff", baseline);
    assert.ok(diff.endsWith("\n-base\n+approved"));
    console.log("SIGKILL; aborted HTTP closed; auxiliary 403:", auxiliary);
    console.log(diff);
} finally {
    clearTimeout(timer);
    killGroup();
    await closed;
    server.close();
    server.closeAllConnections();
    rmSync(root, { recursive: true, force: true });
}

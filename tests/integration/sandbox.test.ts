import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import {
    link,
    mkdir,
    mkdtemp,
    readFile,
    rm,
    symlink,
    writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import {
    preflightSandbox,
    startSandbox,
    type SandboxOptions,
} from "../../src/sandbox/runtime.ts";

async function fixture(t: TestContext) {
    const root = await mkdtemp("/tmp/siddhi-sandbox-");
    const workspace = root + "/export";
    const gatewaySocket = root + "/gateway.sock";
    const controller = new AbortController();
    const gateway = createServer((request, response) => {
        response.end("fixture:" + request.url);
    });
    t.after(async () => {
        controller.abort();
        gateway.close();
        await rm(root, { recursive: true, force: true });
    });
    await mkdir(workspace, { mode: 0o700 });
    await writeFile(workspace + "/allowed", "base");
    await writeFile(root + "/master.key", "synthetic");
    gateway.listen(gatewaySocket);
    await once(gateway, "listening");
    const lines: string[] = [];
    const options: SandboxOptions = {
        workspace,
        gatewaySocket,
        executable: process.execPath,
        args: ["-e", "process.exit(42)"],
        deadline: new Date(Date.now() + 10_000),
        signal: controller.signal,
        onLine: (line) => lines.push(line),
    };
    return { root, options, controller, lines, gateway };
}

test("S08 · preflight fails closed on unavailable or unsafe mounts", async (t) => {
    const { root, options, gateway } = await fixture(t);
    const { workspace } = options;
    await assert.rejects(
        preflightSandbox({ ...options, executable: root + "/missing" }),
        /SANDBOX_UNAVAILABLE/,
    );
    await assert.rejects(
        preflightSandbox({ ...options, gatewaySocket: root + "/master.key" }),
        /SANDBOX_GATEWAY/,
    );
    for (const attach of [symlink, link]) {
        await attach(root + "/master.key", workspace + "/leak");
        await assert.rejects(startSandbox(options), /SANDBOX_EXPORT/);
        await rm(workspace + "/leak");
    }
    await assert.rejects(
        startSandbox({ ...options, homeFiles: { "../../work/evil": "x" } }),
        /SANDBOX_CONFIG/,
    );
    gateway.close();
    await assert.rejects(startSandbox(options), /SANDBOX_UNAVAILABLE/);
});

test("S10 · only staged files and the fixed gateway bridge are reachable", async (t) => {
    const { root, options, lines } = await fixture(t);
    let contacts = 0;
    const host = createServer((_, response) => {
        contacts++;
        response.end("unexpected");
    });
    t.after(() => void host.close());
    host.listen(0, "127.0.0.1");
    await once(host, "listening");
    const address = host.address();
    assert.ok(address && typeof address === "object");
    process.env.SIDDHI_TEST_MARKER = "synthetic";
    t.after(() => {
        delete process.env.SIDDHI_TEST_MARKER;
    });
    options.homeFiles = { ".codex/config.toml": "isolated" };
    options.args = [
        "-e",
        `const fs = require('node:fs');
        const lines = require('node:readline').createInterface({input:process.stdin});
        lines.on('line', async line => {
            const {path, url} = JSON.parse(line);
            const read = file => fs.readFileSync(file, 'utf8');
            if (fs.existsSync(path) || fs.existsSync('/etc/passwd') ||
                fs.existsSync('/proc/1/root'+path) || process.env.SIDDHI_TEST_MARKER) process.exit(2);
            fs.closeSync(fs.openSync('/dev/null','w'));
            try { await fetch(url); process.exit(3); } catch {}
            try { fs.appendFileSync('/bridge.ts', 'x'); process.exit(4); } catch {}
            fs.writeFileSync('allowed',read('allowed')+' edited');
            const text = await (await fetch(process.env.OPENAI_BASE_URL+'/models')).text();
            console.log([process.cwd(), read(process.env.CODEX_HOME+'/config.toml'),text].join(' '));
            lines.close(); process.stdin.destroy();
        });`,
    ];
    await preflightSandbox(options);
    assert.equal(
        await readFile(options.workspace + "/allowed", "utf8"),
        "base",
    );
    const session = await startSandbox(options);
    await assert.rejects(startSandbox(options), /SANDBOX_BUSY/);
    await assert.rejects(session.send("a\nb"), /SANDBOX_INPUT/);
    await session.send(
        JSON.stringify({
            path: root + "/master.key",
            url: `http://127.0.0.1:${address.port}`,
        }),
    );
    assert.deepEqual(await session.stopped, { reason: "exit", code: 0 });
    assert.deepEqual(lines, ["/work isolated fixture:/v1/models"]);
    assert.equal(contacts, 0);
    assert.equal(
        await readFile(options.workspace + "/allowed", "utf8"),
        "base edited",
    );
});

for (const reason of ["stop", "deadline"] as const) {
    test(`S08 · ${reason} reaps detached descendants`, async (t) => {
        const { options, controller, gateway } = await fixture(t);
        // Use a real OS deadline: the detached grandchild holds the HTTP
        // connection open independently of both stdio and the agent.
        if (reason === "deadline") {
            options.deadline = new Date(Date.now() + 1500);
        }
        gateway.removeAllListeners("request");
        const connected = once(gateway, "request", {
            signal: AbortSignal.timeout(3000),
        });
        options.args = [
            "-e",
            `require('node:child_process').spawn(process.execPath, ['-e',
                "require('node:http').get({socketPath:'/run/gateway.sock',path:'/hold'})"
            ], {detached:true, stdio:'ignore'})`,
        ];
        const session = await startSandbox(options);
        const [request] = await connected;
        const closed = once(request.socket, "close", {
            signal: AbortSignal.timeout(3000),
        });
        assert.equal(request.url, "/hold");
        if (reason === "stop") controller.abort();
        assert.equal((await session.stopped).reason, reason);
        await closed;
        assert.equal((await session.stop()).reason, reason);
    });
}

test("S08 · explicit stop handles a stalled in-namespace bridge", async (t) => {
    const { options, gateway } = await fixture(t);
    // A stopped relay cannot acknowledge EOF or deliver stdout. Observe the
    // guest independently over the one permitted socket.
    gateway.removeAllListeners("request");
    const connected = once(gateway, "request", {
        signal: AbortSignal.timeout(3000),
    });
    options.args = [
        "-e",
        `process.kill(process.ppid, 'SIGSTOP');
        require('node:http').get({socketPath:'/run/gateway.sock',path:'/hold'})`,
    ];
    const session = await startSandbox(options);
    const [request] = await connected;
    const closed = once(request.socket, "close", {
        signal: AbortSignal.timeout(3000),
    });
    assert.equal((await session.stop()).reason, "stop");
    await closed;
});

test("S08 · runaway stderr stops without forwarding diagnostics", async (t) => {
    const { options, lines } = await fixture(t);
    options.args = ["-e", "process.stderr.write('x'.repeat(2**21))"];
    const session = await startSandbox(options);
    assert.equal((await session.stopped).reason, "limit");
    assert.deepEqual(lines, []);
});

test("S08 · cancellation during the final lease check does not start the agent", async (t) => {
    const { options, controller } = await fixture(t);
    options.args = [
        "-e",
        "require('node:fs').writeFileSync('/work/allowed','started')",
    ];
    const gate = new EventEmitter();
    const waiting = once(gate, "waiting");
    const launch = startSandbox({
        ...options,
        beforeStart: async () => {
            gate.emit("waiting");
            await once(gate, "permission");
        },
    });
    await waiting;
    controller.abort();
    gate.emit("permission");
    await assert.rejects(launch, /SANDBOX_UNAVAILABLE/);
    assert.equal(
        await readFile(options.workspace + "/allowed", "utf8"),
        "base",
    );
});

test("S08 · bounded drain reaps a background process inheriting the output pipe", async (t) => {
    const { options, lines } = await fixture(t);
    options.args = [
        "-e",
        `require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore',1,'ignore'],detached:true}).unref();console.log('delivered')`,
    ];
    const session = await startSandbox(options);
    // An inherited descriptor prevents proving EOF. Do not claim success.
    assert.deepEqual(await session.stopped, { reason: "exit", code: 1 });
    assert.deepEqual(lines, ["delivered"]);
});

test("S08 · the last large protocol message is complete before a successful exit", async (t) => {
    const { options, lines } = await fixture(t);
    options.args = ["-e", "console.log('x'.repeat(3*1024*1024)+'-done')"];
    const session = await startSandbox(options);
    assert.deepEqual(await session.stopped, { reason: "exit", code: 0 });
    assert.equal(lines.length, 1);
    assert.equal(lines[0].length, 3 * 1024 * 1024 + 5);
    assert.ok(lines[0].endsWith("-done"));
});

test("S08 · slow readers retain the last complete message across prolonged output backpressure", async (t) => {
    const { options, lines } = await fixture(t);
    options.args = [
        "-e",
        "for(let i=0;i<20;i++) console.log(i+':'+ 'z'.repeat(32768)); console.log('complete')",
    ];
    options.onLine = (line) => {
        // Real receiver backpressure, longer than the orphaned-writer timeout.
        if (!lines.length)
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
        lines.push(line);
    };
    const session = await startSandbox(options);
    assert.deepEqual(await session.stopped, { reason: "exit", code: 0 });
    assert.equal(lines.length, 21);
    assert.equal(lines.at(-1), "complete");
    for (let n = 0; n < 20; n++)
        assert.equal(lines[n], n + ":" + "z".repeat(32768));
});

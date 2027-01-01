import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { release } from "node:os";
import { sha256 } from "../../scripts/release/integrity.ts";
import { visitInstallation } from "./install-ui.ts";

const archive = resolve(process.argv[2]);
const base = resolve(process.argv[3]);
const target = process.platform + "-" + process.arch;
const started = new Date().toISOString();
assert.ok(process.getuid?.());
const sandbox = join(base, "installed copy");
const out = join(base, "proof");
mkdirSync(sandbox);
mkdirSync(out);
for (const cmd of ["docker", "pg_ctl", "psql", "postgres"]) {
    const missing = spawnSync(cmd, ["--version"]);
    assert.equal(
        (missing.error as NodeJS.ErrnoException)?.code,
        "ENOENT",
        cmd + " must not be installed",
    );
}
assert.ok(!existsSync("/var/run/docker.sock"));
// An offline test must fail closed if the test harness did not isolate egress.
const net = await new Promise<string | undefined>((done) => {
    const socket = connect({ host: "192.0.2.1", port: 9 });
    socket.setTimeout(1500, () => socket.destroy());
    socket.once("connect", () => socket.destroy());
    socket.once("error", (e: NodeJS.ErrnoException) => done(e.code));
    socket.once("close", () => done(undefined));
});
assert.ok(
    ["ENETUNREACH", "EHOSTUNREACH", "EPERM", "EACCES"].includes(net ?? ""),
    "offline gate: " + net,
);
const hash = sha256(archive);
assert.equal(readFileSync(archive + ".sha256", "utf8").split(/\s+/)[0], hash);
execFileSync("tar", ["-xzf", archive, "-C", sandbox]);
const dir = join(sandbox, "siddhi");
const config = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
assert.equal(config.target, target);
assert.equal(config.nativeAddons, 0);
assert.equal(config.postgres.pgMajor, 19);
assert.equal(existsSync(join(dir, "node_modules/reylo/src/cli.js")), false);
const verify = join(dir, "verify");
execFileSync(verify);
const guide = join(dir, "使用说明.txt");
const original = readFileSync(guide);
writeFileSync(guide, "truncated");
assert.equal(spawnSync(verify).status, 1);
writeFileSync(guide, original);
const marker = (root: string) =>
    JSON.parse(readFileSync(join(root, ".siddhi-instance.json"), "utf8"));
const pid = (root: string) => join(root, "pgdata/postmaster.pid");
async function ready(origin: string) {
    const result = await fetch(origin + "/api/ready", {
        signal: AbortSignal.timeout(10000),
    });
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { status: "ready" });
}
async function start(root: string) {
    const server = spawn(join(dir, "start"), [], {
        cwd: base,
        env: {
            SIDDHI_DATA: root,
            REYLO_ENGINE_PATH: "/external-engine-must-not-load",
            PORT: "0",
            PATH: "/usr/bin:/bin",
            HOME: base,
            LC_ALL: "C",
        },
        stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = once(server, "exit");
    const log = createInterface({ input: server.stdout });
    let failure: string | undefined;
    createInterface({ input: server.stderr }).on("line", (line) => {
        if (line.startsWith('{"event":"startup_failed"')) {
            failure = line;
            server.kill("SIGTERM");
        } else console.error(line);
    });
    const deadline = setTimeout(() => server.kill("SIGTERM"), 90000);
    let origin = "";
    const stop = async () => {
        server.kill("SIGTERM");
        const [exit, signal] = await exited;
        assert.equal(exit, 0, "unclean stop: " + signal);
        assert.ok(!existsSync(pid(root)));
    };
    try {
        for await (const line of log) {
            const row = JSON.parse(line);
            if (row.event === "listening")
                origin = "http://127.0.0.1:" + row.port;
            if (row.event === "database_ready") {
                assert.ok(existsSync(pid(root)));
                await ready(origin);
                return { origin, stop };
            }
        }
        throw new Error(
            failure ?? "Process exited before database became ready",
        );
    } catch (e) {
        server.kill("SIGTERM");
        await exited;
        throw e;
    } finally {
        clearTimeout(deadline);
    }
}
const first = join(base, "offline data");
const second = join(base, "independent data");
const server = await start(first);
const identity = marker(first);
let item: string;
try {
    item = await visitInstallation(
        server.origin,
        "setup",
        join(out, "first.png"),
    );
    await ready(server.origin);
} finally {
    await server.stop();
}
// Initialize the second, independent installation only after the no-PG case.
const other = await start(second);
try {
    const otherPid = readFileSync(pid(second), "utf8").split("\n")[0];
    assert.notEqual(identity.systemId, marker(second).systemId);
    const resumed = await start(first);
    try {
        assert.deepEqual(marker(first), identity);
        assert.equal(
            await visitInstallation(
                resumed.origin,
                "restart",
                join(out, "restart.png"),
            ),
            item,
        );
        await ready(resumed.origin);
        await ready(other.origin);
    } finally {
        await resumed.stop();
    }
    await ready(other.origin);
    assert.equal(readFileSync(pid(second), "utf8").split("\n")[0], otherPid);
} finally {
    await other.stop();
}
execFileSync(verify);
const receipt = {
    target,
    kernel: release(),
    started,
    ended: new Date().toISOString(),
    hash,
    node: config.node.version,
    pg: config.postgres.version,
    minimumGlibc: config.minimumGlibc,
    npm: config.npm.length,
    frontend: config.web.packages.length,
    offline: net,
    absent: ["docker", "psql", "postgres", "pg_ctl"],
    changedFileRejected: true,
    addons: config.nativeAddons,
    pgMajor: identity.pgMajor,
    item,
    afterBrowser: "ready",
    restart: "same item and installation",
    coexistence: "second PG pid unchanged",
    cleanShutdown: true,
};
writeFileSync(
    join(out, "native.json"),
    JSON.stringify(receipt, null, 2) + "\n",
);
console.log(receipt);

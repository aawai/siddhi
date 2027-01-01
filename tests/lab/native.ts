import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
    existsSync,
    mkdirSync,
    readFileSync,
    writeFileSync,
    renameSync,
} from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { release } from "node:os";
import { sha256 } from "../../scripts/release/integrity.ts";
import { visitInstallation } from "./install-ui.ts";
import { browserClient } from "../support/identity.ts";
import { password } from "../e2e/session.ts";
import type { BackupStatus } from "../../shared/backups.ts";
import { setTimeout as wait } from "node:timers/promises";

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
assert.equal(config.upgradeSource.pgMajor, 18);
assert.equal(existsSync(join(dir, "node_modules/reylo/src/cli.js")), false);
const verify = join(dir, "verify");
execFileSync(verify);
assert.match(
    execFileSync(join(dir, "studio"), ["--help"], { encoding: "utf8" }),
    /行动编号/,
);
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
async function start(root: string, configFile?: string) {
    const server = spawn(join(dir, "start"), [], {
        cwd: base,
        env: {
            SIDDHI_DATA: root,
            SIDDHI_BACKUP_TARGET_FILE: configFile,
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
assert.equal(identity.build, sha256(join(dir, "SHA256SUMS")));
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
// The package also contains src/app.ts. A missing checksum inventory must
// not turn it into a source checkout and let a damaged updater touch data.
const inventory = join(dir, "SHA256SUMS");
const held = join(base, "held-inventory");
renameSync(inventory, held);
try {
    for (const command of ["start", "update"]) {
        const attempt = spawnSync(join(dir, command), [], {
            env: { SIDDHI_DATA: first, PATH: "/usr/bin:/bin", HOME: base },
            timeout: 15000,
        });
        assert.equal(attempt.status, 1);
        assert.deepEqual(marker(first), identity);
        assert.ok(!existsSync(pid(first)));
    }
} finally {
    renameSync(held, inventory);
}
const metadata = join(dir, "package.json");
const originalMetadata = readFileSync(metadata);
try {
    writeFileSync(
        metadata,
        '{"name":"siddhi","type":"module","private":true}\n',
    );
    const attempt = spawnSync(join(dir, "update"), [], {
        env: { SIDDHI_DATA: first, PATH: "/usr/bin:/bin", HOME: base },
        timeout: 20000,
    });
    assert.equal(attempt.status, 1);
    assert.deepEqual(marker(first), identity);
} finally {
    writeFileSync(metadata, originalMetadata);
}
// Initialize the second, independent installation only after the no-PG case.
const other = await start(second);
try {
    const otherPid = readFileSync(pid(second), "utf8").split("\n")[0];
    assert.notEqual(identity.systemId, marker(second).systemId);
    // The offline host cannot reach a remote store. An explicit invalid
    // target must propagate to the packaged scheduler and fail closed.
    const resumed = await start(first, join(base, "missing target.json"));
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
        const owner = browserClient(resumed.origin);
        await owner.write("/login", { handle: "甲", password });
        const status = () => owner.read<BackupStatus>("/backups");
        const before = await status();
        assert.equal(before.target, "invalid");
        await owner.write("/backups/schedule", {
            expectedNext: before.nextAt,
            intervalMinutes: 1440,
            runNow: true,
        });
        const deadline = performance.now() + 60000;
        let result = await status();
        while (!result.lastAttempt && performance.now() < deadline) {
            await wait(250);
            result = await status();
        }
        assert.equal(result.lastAttempt?.kind, "scheduled");
        assert.equal(result.lastError, "INVALID_BACKUP_TARGET");
        assert.equal(result.lastSuccess, null);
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
    migrationSource: config.upgradeSource.version,
    minimumGlibc: config.minimumGlibc,
    npm: config.npm.length,
    frontend: config.web.packages.length,
    offline: net,
    absent: ["docker", "psql", "postgres", "pg_ctl"],
    changedFileRejected: true,
    changedPackageMetadataRejected: true,
    missingInventoryRejected: ["start", "update"],
    addons: config.nativeAddons,
    pgMajor: identity.pgMajor,
    item,
    afterBrowser: "ready",
    restart: "same item and installation",
    coexistence: "second PG pid unchanged",
    cleanShutdown: true,
    missingBackupTarget: "scheduled failure without fallback",
};
writeFileSync(
    join(out, "native.json"),
    JSON.stringify(receipt, null, 2) + "\n",
);
console.log(receipt);

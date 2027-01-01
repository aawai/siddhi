import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect } from "@playwright/test";

// Never touch a developer's login services; use a clean ephemeral runner.
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
const base = resolve(process.env.RUNNER_TEMP!, "lab");
const dir = join(base, "installed copy/siddhi");
const cmd = join(dir, "service");
const data = join(base, "offline data");
const pid = join(data, "pgdata/postmaster.pid");
const marker = join(data, ".siddhi-instance.json");
const identity = readFileSync(marker, "utf8");
const env = {
    ...process.env,
    SIDDHI_DATA: data,
    PORT: "16388",
    HOST: "127.0.0.1",
};
const service = (command: string) =>
    execFileSync(cmd, [command], { env, stdio: "inherit" });
const alias = join(base, "indirect");
symlinkSync(dir, alias);
const invalid = spawnSync(cmd, ["install"], {
    env: { ...env, SIDDHI_DATA: join(alias, "future") },
    encoding: "utf8",
});
assert.equal(invalid.status, 1);
assert.match(invalid.stderr, /安装目录之外/);
async function live() {
    await expect
        .poll(
            async () => {
                if (!existsSync(pid)) return false;
                const res = await fetch("http://127.0.0.1:16388/api/ready", {
                    signal: AbortSignal.timeout(4000),
                }).catch(() => undefined);
                return res?.ok === true;
            },
            { timeout: 90000 },
        )
        .toBe(true);
    service("status");
    assert.equal(readFileSync(marker, "utf8"), identity);
}
service("install");
try {
    await live();
    const duplicate = spawnSync(cmd, ["install"], { env, encoding: "utf8" });
    assert.equal(duplicate.status, 1);
    assert.match(duplicate.stderr, /已有同名服务/);
    service("stop");
    assert.ok(!existsSync(pid));
    service("start");
    await live();
} finally {
    service("remove");
}
assert.ok(!existsSync(pid));
assert.equal(readFileSync(marker, "utf8"), identity);
const proof = {
    manager: process.platform === "linux" ? "systemd --user" : "launchd",
    aliasRejected: true,
    duplicateRejected: true,
    first: "ready",
    restart: "ready",
    removed: true,
    dataRetained: true,
};
writeFileSync(
    join(base, "proof/service.json"),
    JSON.stringify(proof, null, 2) + "\n",
);
console.log(proof);

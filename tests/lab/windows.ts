import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect } from "@playwright/test";
import { sha256 } from "../../scripts/release/integrity.ts";
import { password } from "../e2e/session.ts";
import { visitInstallation } from "./install-ui.ts";

assert.equal(process.platform, "win32");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
const cwd = resolve("deploy/windows");
const out = join(process.env.RUNNER_TEMP!, "proof");
mkdirSync(out);
const archive = join(cwd, "siddhi-linux-x64.tar.gz");
const digest = sha256(archive);
assert.equal(readFileSync(archive + ".sha256", "utf8").split(/\s+/)[0], digest);
const origin = "http://127.0.0.1:3080";
const project = "siddhi-" + crypto.randomUUID();
const wsl = ["-u", "root", "--"];
const docker = [...wsl, "docker", "compose", "--project-name", project];
const command = (...args: string[]) =>
    execFileSync("wsl.exe", [...docker, ...args], {
        cwd,
        stdio: "inherit",
        timeout: 600000,
    });
const init = () =>
    spawnSync(
        "wsl.exe",
        [...docker, "run", "--rm", "-T", "siddhi", "./initialize"],
        {
            cwd,
            encoding: "utf8",
            timeout: 120000,
            input: JSON.stringify({ handle: "甲", password }),
        },
    );
const daemon = spawn(
    "wsl.exe",
    [...wsl, "dockerd", "--host=unix:///run/docker.sock"],
    { cwd, stdio: "inherit" },
);
async function up() {
    command("up", "-d");
    await expect
        .poll(
            async () => {
                const response = await fetch(origin + "/api/ready", {
                    signal: AbortSignal.timeout(3000),
                }).catch(() => undefined);
                return response?.status;
            },
            { timeout: 90000 },
        )
        .toBe(200);
}
try {
    await expect
        .poll(
            () =>
                spawnSync("wsl.exe", [...wsl, "docker", "info"], {
                    cwd,
                    timeout: 5000,
                }).status,
            { timeout: 90000 },
        )
        .toBe(0);
    command("version");
    command("build");
    const setup = init();
    assert.equal(setup.status, 0, setup.stderr);
    const duplicate = init();
    assert.notEqual(duplicate.status, 0);
    assert.match(duplicate.stderr, /ALREADY_INITIALIZED/);
    await up();
    const item = await visitInstallation(
        origin,
        "create",
        join(out, "first.png"),
    );
    const occupied = init();
    assert.equal(occupied.status, 73, occupied.stderr);
    command("down");
    await up();
    assert.equal(
        await visitInstallation(origin, "restart", join(out, "restart.png")),
        item,
    );
    const proof = {
        client: process.platform,
        server: "WSL2 · Linux x64 · Compose",
        hash: digest,
        duplicatePrevented: true,
        volumeLock: true,
        item,
        downAndUp: "same item",
    };
    writeFileSync(
        join(out, "windows.json"),
        JSON.stringify(proof, null, 2) + "\n",
    );
    console.log(proof);
} catch (error) {
    spawnSync("wsl.exe", [...docker, "logs", "--tail", "30"], {
        cwd,
        stdio: "inherit",
    });
    throw error;
} finally {
    spawnSync("wsl.exe", [...docker, "down", "--volumes"], {
        cwd,
        stdio: "inherit",
        timeout: 340000,
    });
    daemon.kill();
}

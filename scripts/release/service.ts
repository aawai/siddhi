import { execFileSync, spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import {
    lstatSync,
    mkdirSync,
    readFileSync,
    realpathSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { verify } from "./integrity.ts";

const root = resolve(import.meta.dirname, "../..");
const home = homedir();
const uid = process.getuid?.();
const linux = process.platform === "linux";
const label = "org.siddhi.server";
const domain = `gui/${uid}`;
const unit = "siddhi.service";
const config = process.env.XDG_CONFIG_HOME || join(home, ".config");
const file = linux
    ? join(config, "systemd/user", unit)
    : join(home, "Library/LaunchAgents", label + ".plist");
const command = process.argv[2];
const systemctl = "/usr/bin/systemctl";
const launchctl = "/bin/launchctl";

function checkLocation(path: string) {
    if (!isAbsolute(path) || path.split("/").includes(".."))
        throw new Error("数据和密钥必须使用不含上级跳转的绝对路径。");
    let ancestor = path;
    while (!lstatSync(ancestor, { throwIfNoEntry: false }))
        ancestor = dirname(ancestor);
    // Resolve the closest existing ancestor, including symlinked parents,
    // before accepting a not-yet-created data directory or key file.
    const physical = realpathSync.native(ancestor);
    if (physical === root || physical.startsWith(root + "/"))
        throw new Error("数据和密钥必须使用安装目录之外的绝对路径。");
}

function environment() {
    const env: Record<string, string> = {
        SIDDHI_DATA:
            process.env.SIDDHI_DATA || join(home, ".local/share/siddhi"),
    };
    for (const name of [
        "HOST",
        "PORT",
        "SIDDHI_ORIGIN",
        "SIDDHI_ALLOW_HTTP",
        "SIDDHI_MASTER_KEY_FILE",
        "SIDDHI_BACKUP_TARGET_FILE",
    ]) {
        const value = process.env[name];
        if (value !== undefined) env[name] = value;
    }
    for (const path of [
        env.SIDDHI_DATA,
        env.SIDDHI_MASTER_KEY_FILE,
        env.SIDDHI_BACKUP_TARGET_FILE,
    ]) {
        if (path !== undefined) checkLocation(path);
    }
    for (const value of [root, ...Object.values(env)]) {
        if (/[\r\n\t]/.test(value))
            throw new Error("服务参数不能含换行或制表符。");
    }
    return Object.entries(env);
}

function systemdUnit() {
    // Environment= expands % specifiers but not $. The ':' command prefix
    // disables $ expansion in ExecStart; no shell parses these arguments.
    const quote = (text: string) => JSON.stringify(text.replaceAll("%", "%%"));
    const variables = environment().map(
        ([key, value]) => `Environment=${quote(`${key}=${value}`)}`,
    );
    return `[Unit]
Description=Siddhi

[Service]
Type=exec
ExecStart=${quote(":" + join(root, "start"))}
${variables.join("\n")}
KillMode=mixed
TimeoutStopSec=300
UMask=0077

[Install]
WantedBy=default.target
`;
}

function launchAgent() {
    const xml = (text: string) =>
        text
            .replaceAll("&", "&amp;")
            .replaceAll("<", "&lt;")
            .replaceAll(">", "&gt;");
    const variables = environment().map(
        ([key, value]) => `<key>${key}</key><string>${xml(value)}</string>`,
    );
    return `<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${xml(join(root, "start"))}</string></array>
<key>EnvironmentVariables</key><dict>${variables.join("\n")}</dict>
<key>RunAtLoad</key><true/>
<key>ExitTimeOut</key><integer>300</integer>
<key>AbandonProcessGroup</key><true/>
</dict></plist>
`;
}

// Refuse to manage another unpacked copy's registration, or a file edited
// outside this tool. An absent or modified file never authorizes a stop.
function registration(body: string) {
    const id = hash("sha256", root + "\0" + body);
    return (linux ? `# siddhi ${id}` : `<!-- siddhi ${id} -->`) + "\n" + body;
}

function requireOwned() {
    const stat = lstatSync(file);
    if (stat.uid !== uid || !stat.isFile())
        throw new Error("服务定义不属于当前用户。");
    const text = readFileSync(file, "utf8");
    if (registration(text.slice(text.indexOf("\n") + 1)) !== text)
        throw new Error("服务属于其他安装或定义已更改，未操作。");
}

function system(...args: string[]) {
    execFileSync(systemctl, ["--user", ...args], { stdio: "inherit" });
}

function launch(...args: string[]) {
    execFileSync(launchctl, args, { stdio: "inherit" });
}

// A removed systemd file can leave an active process. Absence is a positive
// finding about *both* the registration and the runtime, not an exit code.
function state() {
    if (linux) {
        const result = spawnSync(
            systemctl,
            [
                "--user",
                "show",
                "-p",
                "LoadState,ActiveState,FragmentPath",
                unit,
            ],
            { encoding: "utf8" },
        );
        if (result.error) throw result.error;
        const fields = Object.fromEntries(
            result.stdout
                .trim()
                .split("\n")
                .map((line) => {
                    const at = line.indexOf("=");
                    return [line.slice(0, at), line.slice(at + 1)];
                }),
        );
        if (
            fields.LoadState === "not-found" &&
            fields.ActiveState === "inactive" &&
            fields.FragmentPath === ""
        )
            return;
        if (result.status !== 0 || !fields.ActiveState || !fields.LoadState)
            throw new Error("无法查询当前用户的服务管理器。");
        return {
            path: fields.FragmentPath,
            active:
                fields.ActiveState !== "inactive" &&
                fields.ActiveState !== "failed",
            pid: undefined,
        };
    }
    const result = spawnSync(launchctl, ["print", domain + "/" + label], {
        encoding: "utf8",
    });
    if (result.error) throw result.error;
    if (result.status === 113) return;
    if (result.status !== 0)
        throw new Error("无法查询当前登录会话的服务管理器。");
    const pid = result.stdout.match(/^\s*pid = (\d+)$/m)?.[1];
    return {
        path: result.stdout.match(/^\s*path = (.+)$/m)?.[1],
        active: true,
        pid: pid ? Number(pid) : undefined,
    };
}

function ownState() {
    const status = state();
    if (status && status.path !== file)
        throw new Error("当前用户服务不指向本安装目录。");
    return status;
}
function alive(pid: number) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
        throw error;
    }
}
async function bootout(status: ReturnType<typeof state>) {
    const data = execFileSync(
        "/usr/bin/plutil",
        [
            "-extract",
            "EnvironmentVariables.SIDDHI_DATA",
            "raw",
            "-o",
            "-",
            file,
        ],
        { encoding: "utf8" },
    ).replace(/\n$/, "");
    const postmaster = join(data, "pgdata/postmaster.pid");
    if (status) launch("bootout", domain, file);
    // launchd acknowledges a bootout before the job has drained requests.
    const deadline = Date.now() + 310000;
    while (
        (status?.pid && alive(status.pid)) ||
        lstatSync(postmaster, { throwIfNoEntry: false }) ||
        state()
    ) {
        if (Date.now() >= deadline)
            throw new Error("无法确认服务和数据库已安全退出，未移除注册文件。");
        await delay(200);
    }
}
function install() {
    verify(root);
    if (lstatSync(file, { throwIfNoEntry: false }) || state())
        throw new Error("已有同名服务，未覆盖。请先从原安装目录移除。");
    const definition = registration(linux ? systemdUnit() : launchAgent());
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, definition, { flag: "wx", mode: 0o600 });
    try {
        if (linux) {
            system("daemon-reload");
            if (!ownState()) throw new Error("服务管理器未识别注册文件。");
            system("enable", "--now", unit);
        } else launch("bootstrap", domain, file);
    } catch (error) {
        // Never stop a job after an ambiguous failure, or disable another
        // user's configuration. Roll back only our unchanged, inactive file.
        const status = state();
        if (!status?.active) {
            requireOwned();
            if (readFileSync(file, "utf8") === definition) {
                if (linux && status?.path === file) system("disable", unit);
                unlinkSync(file);
                if (linux) system("daemon-reload");
            }
        }
        throw error;
    }
}

async function run() {
    if (!uid || !isAbsolute(file) || (!linux && process.platform !== "darwin"))
        throw new Error("请在受支持系统的普通用户登录会话中执行。");
    if (
        process.argv.length !== 3 ||
        !["install", "start", "stop", "status", "remove"].includes(command)
    )
        throw new Error("用法：./service install|start|stop|status|remove");
    if (command === "install") return install();
    requireOwned();
    const status = ownState();
    if (linux) {
        if (command !== "remove") {
            if (!status)
                throw new Error("未注册此服务，请先移除失效定义并重新注册。");
            system("--no-pager", command, unit);
            return;
        }
        if (status) system("disable", "--now", unit);
    } else {
        if (command === "status") return launch("print", domain + "/" + label);
        if (command === "start") return launch("bootstrap", domain, file);
        await bootout(status);
        if (command !== "remove") return;
    }
    requireOwned();
    unlinkSync(file);
    if (linux) system("daemon-reload");
    console.log("已移除当前用户的服务，程序、数据、备份和密钥均已保留。");
}

await run();

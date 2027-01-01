import { execFile } from "node:child_process";
import { access, lstat, open, opendir, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { endianness } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { SandboxOptions } from "./runtime.ts";

const ldd = promisify(execFile);

// The deployment supplies only trusted native executables, never paths from an
// action. Resolve their exact system libraries, not /usr, /etc or a package tree.
async function libraries(executable: string, signal: AbortSignal) {
    const file = await lstat(executable);
    if (!file.isFile() || file.mode & 0o022) throw new Error("SANDBOX_BINARY");
    await access(executable, constants.X_OK);
    const binary = await open(executable);
    try {
        const header = Buffer.alloc(20);
        const machine = process.arch === "arm64" ? 183 : 62;
        if (
            (await binary.read(header)).bytesRead !== header.length ||
            header.readUInt32BE() !== 0x7f454c46 ||
            header[4] !== 2 ||
            header.readUInt16LE(18) !== machine
        ) {
            throw new Error("SANDBOX_BINARY");
        }
    } finally {
        await binary.close();
    }
    const { stdout } = await ldd("/usr/bin/ldd", [executable], {
        env: { PATH: "/usr/bin", LC_ALL: "C" },
        cwd: "/",
        timeout: 3000,
        signal,
    }).catch((error: { stderr?: string }) => {
        if (error.stderr?.trim() === "not a dynamic executable") {
            return { stdout: "" }; // Static Codex distribution.
        }
        throw error;
    });
    const paths = [];
    for (const line of stdout.trim().split("\n")) {
        if (!line || /^\s*(linux-vdso|statically linked)/.test(line)) continue;
        const path = line.trim().split(" => ").at(-1)!.split(" ")[0];
        if (!/^\/(usr\/)?lib(64)?\/[\w.+/-]+$/.test(path)) {
            throw new Error("SANDBOX_LIBRARY");
        }
        paths.push(path);
    }
    return paths;
}

async function privateDirectory(path: string) {
    const dir = await lstat(path);
    if (
        !dir.isDirectory() ||
        dir.uid !== process.getuid!() ||
        dir.mode & 0o077 ||
        (await realpath(path)) !== path
    ) {
        throw new Error("SANDBOX_DIRECTORY");
    }
    return dir.dev;
}

// Only an exclusively owned, freshly staged export. Never a checkout or data
// directory. Hard links and sockets could grant authority beyond the export.
async function checkExport(path: string, dev: number, signal: AbortSignal) {
    for await (const entry of await opendir(path)) {
        signal.throwIfAborted();
        const child = join(path, entry.name);
        const stat = await lstat(child);
        if (entry.name === ".git" || stat.dev !== dev) {
            throw new Error("SANDBOX_EXPORT");
        }
        if (stat.isDirectory()) await checkExport(child, dev, signal);
        else if (!stat.isFile() || stat.nlink !== 1) {
            throw new Error("SANDBOX_EXPORT");
        }
    }
}

export async function linuxArguments(options: SandboxOptions) {
    if (
        process.platform !== "linux" ||
        !["x64", "arm64"].includes(process.arch) ||
        endianness() !== "LE" ||
        !process.getuid?.()
    ) {
        throw new Error("SANDBOX_UNSUPPORTED");
    }
    const { workspace, gatewaySocket, executable, tools, signal } = options;
    const dev = await privateDirectory(workspace);
    await checkExport(workspace, dev, signal);
    await privateDirectory(dirname(gatewaySocket));
    const socket = await lstat(gatewaySocket);
    if (
        !socket.isSocket() ||
        socket.uid !== process.getuid() ||
        (await realpath(gatewaySocket)) !== gatewaySocket
    ) {
        throw new Error("SANDBOX_GATEWAY");
    }
    const binaries = new Map([
        ["/bin/node", process.execPath],
        ["/agent", executable],
    ]);
    for (const [name, path] of Object.entries(tools ?? {})) {
        if (!/^[\w-][\w.+-]*$/.test(name) || name === "node") {
            throw new Error("SANDBOX_TOOL");
        }
        binaries.set("/bin/" + name, path);
    }
    const mounts: string[] = [];
    const dependencies = new Set<string>();
    const checked = new Set<string>();
    for (const [guest, path] of binaries) {
        if (
            (await realpath(path)) !== path ||
            path.startsWith(workspace + "/")
        ) {
            throw new Error("SANDBOX_BINARY");
        }
        if (!checked.has(path)) {
            for (const lib of await libraries(path, signal)) {
                dependencies.add(lib);
            }
            checked.add(path);
        }
        mounts.push("--ro-bind", path, guest);
    }
    for (const lib of dependencies) mounts.push("--ro-bind", lib, lib);
    for (const name of ["null", "zero", "random", "urandom"]) {
        mounts.push("--dev-bind", `/dev/${name}`, `/dev/${name}`);
    }
    const bridge = fileURLToPath(new URL("./bridge.ts", import.meta.url));
    // The service account must have a deployment memory and disk quota as
    // rlimits constrain individual processes/files, not their aggregate usage.
    // prettier-ignore
    return [
        "--core=0", "--data=2147483648", "--nofile=512", "--nproc=2048",
        "--fsize=201326592", "--cpu=3600", "--", "/usr/bin/bwrap",
        "--unshare-all", "--unshare-user", "--unshare-net", "--unshare-pid",
        "--disable-userns", "--assert-userns-disabled", "--cap-drop", "ALL",
        "--new-session", "--die-with-parent", "--clearenv", "--seccomp", "3",
        "--sync-fd", "4",
        "--hostname", "sandbox", "--proc", "/proc", "--remount-ro", "/proc",
        "--size", "134217728", "--tmpfs", "/tmp",
        // omp unpacks its bundled native addon here; the default 64 MiB is insufficient.
        "--size", "201326592", "--tmpfs", "/home",
        ...mounts,
        "--symlink", "/proc/self/fd", "/dev/fd",
        "--ro-bind", bridge, "/bridge.ts",
        "--ro-bind", gatewaySocket, "/run/gateway.sock",
        "--bind", workspace, "/work", "--chdir", "/work", "--remount-ro", "/",
        "--", "/bin/node", "/bridge.ts",
    ];
}

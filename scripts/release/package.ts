import { execFileSync } from "node:child_process";
import {
    chmodSync,
    copyFileSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pgRootFor, verifyInstallation } from "../../src/database/runtime.ts";
import type { PgMajor } from "../../src/database/distributions.ts";
import { copyDependencies } from "./dependencies.ts";
import { checksums, files, sha256 } from "./integrity.ts";

const root = resolve(import.meta.dirname, "../..");
const target = `${process.platform}-${process.arch}`;
const version = "26.11.1";
const archives: Record<string, string> = {
    "darwin-arm64":
        "d916511b55965e91be7a88e17f88d895b6793ceaba3e6c9b194aefe51c2c65ac",
    "linux-arm64":
        "170454fb022f5e9b5f6cc76c25fa32ef5100895be44eb04e92f9780591491bbf",
    "linux-x64":
        "15fc043a51a5783f2f4b634561091658f5a7f0e3db03f997dca3a8033a33e45b",
};

function copy(source: string, destination: string) {
    if (!lstatSync(source).isFile()) throw new Error(`不是普通文件：${source}`);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(source, destination);
}

async function installNode(stage: string, dest: string) {
    const distribution = `node-v${version}-${target}`;
    const name = distribution + ".tar.gz";
    const url = `https://nodejs.org/dist/v${version}/${name}`;
    const dir = process.env.SIDDHI_RELEASE_ARCHIVE_DIR;
    if (dir !== undefined && !isAbsolute(dir))
        throw new Error("SIDDHI_RELEASE_ARCHIVE_DIR 须为绝对路径。");
    const archive = join(dir ?? stage, name);
    if (dir === undefined) {
        const response = await fetch(url);
        if (!response.ok)
            throw new Error(`Node.js 下载失败：${response.status}`);
        writeFileSync(archive, new Uint8Array(await response.arrayBuffer()));
    }
    const digest = sha256(archive);
    if (digest !== archives[target])
        throw new Error("Node.js 压缩包校验失败。");
    execFileSync("tar", [
        "-xzf",
        archive,
        "-C",
        stage,
        `${distribution}/bin/node`,
        `${distribution}/LICENSE`,
    ]);
    const license = "licenses/Node-LICENSE";
    copy(join(stage, distribution, "bin/node"), join(dest, "bin/node"));
    copy(join(stage, distribution, "LICENSE"), join(dest, license));
    return { version, url, sha256: digest, license };
}

function installPostgres(dest: string, major: PgMajor) {
    const source = realpathSync(pgRootFor(major));
    const info = verifyInstallation(source, major);
    const path = `.runtime/pg${major}`;
    const output = join(dest, path);
    const manifest = JSON.parse(
        readFileSync(join(source, info.manifestName), "utf8"),
    );
    const signed = new Set<string>([info.manifestName]);
    for (const { fileName } of manifest.files)
        signed.add(fileName.slice(info.distribution.length + 1));
    // Only signed payloads and in-tree dynamic-library aliases. Never copy
    // arbitrary files in the development runtime or tar its host symlink.
    for (const path of signed) copy(join(source, path), join(output, path));
    for (const entry of readdirSync(source, {
        recursive: true,
        withFileTypes: true,
    })) {
        if (!entry.isSymbolicLink()) continue;
        const path = join(entry.parentPath, entry.name);
        const actual = realpathSync(path);
        if (!signed.has(relative(source, actual)))
            throw new Error(`未校验的 PostgreSQL 链接：${entry.name}`);
        copy(actual, join(output, relative(source, path)));
    }
    verifyInstallation(output, major);
    return {
        ...info,
        source: "theseus-rs/postgresql-binaries",
        license: `${path}/LICENSE`,
        copyright: `${path}/COPYRIGHT`,
        spdx: `${path}/${info.manifestName}`,
    };
}

function installApp(dest: string) {
    for (const path of [
        "scripts/admin.ts",
        "scripts/update.ts",
        "scripts/offline.ts",
        "scripts/release/initialize.ts",
        "scripts/release/service.ts",
        "scripts/private-node/client.ts",
        "scripts/studio/run.ts",
        "scripts/studio/worker.ts",
        "scripts/studio/render.ts",
        "scripts/studio/ffmpeg.ts",
        "scripts/release/integrity.ts",
        "reylo/reylo.lock",
        "reylo/schema.sql",
        "web/dist/index.html",
        "web/dist/licenses.txt",
        "web/dist/Siddhi-Pixel-OFL.txt",
    ])
        copy(join(root, path), join(dest, path));
    for (const [dir, allow] of [
        ["src", /\.(ts|sql)$/],
        ["shared", /\.ts$/],
        [".reylo/queries", /^[a-f\d]+-[a-f\d]+\.json$/],
        ["reylo/migrations", /^\d+_[\w-]+\.sql$/],
        ["web/dist/assets", /\.(css|js|woff2?|ttf|svg|png|webp|wasm)$/],
    ] as const) {
        let count = 0;
        for (const file of files(join(root, dir))) {
            if (
                !allow.test(file) ||
                /(^|[./])(tests?|spec|__tests__)[./]/.test(file)
            )
                continue;
            copy(join(root, dir, file), join(dest, dir, file));
            count++;
        }
        if (!count) throw new Error(`缺少分发文件：${dir}`);
    }
    // The offline loader needs only this configuration, never local env files.
    const config = readFileSync(join(root, ".reylo.yaml"), "utf8");
    if (config.trim() !== "env: []")
        throw new Error("Reylo 配置须为离线模式。");
    writeFileSync(join(dest, ".reylo.yaml"), config);
    writeFileSync(
        join(dest, "package.json"),
        '{"name":"siddhi","type":"module","private":true,"siddhiDistribution":true}\n',
    );
    const licenses = "web/dist/licenses.txt";
    const notices = readFileSync(join(dest, licenses), "utf8");
    const packages = Array.from(
        notices.matchAll(/^## (.+) - (\S+) \((.+)\)$/gm),
        ([, name, version, license]) => ({ name, version, license }),
    );
    for (const font of ["inter", "noto-sans-sc"]) {
        if (
            !packages.some((pkg) => pkg.name === `@fontsource-variable/${font}`)
        )
            throw new Error(`前端许可缺失：${font}`);
    }
    return {
        licenses,
        packages,
        pixelFontLicense: "web/dist/Siddhi-Pixel-OFL.txt",
    };
}

const preload = "--import ./scripts/offline.ts --import reylo/register";
const launchers = {
    start: `${preload} src/main.ts`,
    admin: `${preload} scripts/admin.ts`,
    update: `${preload} scripts/update.ts`,
    initialize: `${preload} scripts/release/initialize.ts`,
    service: "scripts/release/service.ts",
    studio: "scripts/studio/run.ts",
    verify: "scripts/release/integrity.ts",
};
function installLaunchers(dest: string) {
    for (const [name, command] of Object.entries(launchers)) {
        const launcher = `#!/bin/sh
set -eu
umask 077
unset CDPATH NODE_OPTIONS NODE_PATH REYLO_ENGINE_PATH
cd -P "$(dirname "$0")"
${command.startsWith(preload) || name === "studio" ? '"$PWD/bin/node" --no-addons scripts/release/integrity.ts >/dev/null\n' : ""}exec "$PWD/bin/node" --no-addons ${command} "$@"
`;
        writeFileSync(join(dest, name), launcher, { mode: 0o755 });
    }
    copy(join(import.meta.dirname, "usage.txt"), join(dest, "使用说明.txt"));
}

function pack(stage: string, dest: string, destination: string) {
    const name = `siddhi-${target}.tar.gz`;
    const archive = join(stage, name);
    const entries = [
        "siddhi",
        ...readdirSync(dest, { recursive: true, encoding: "utf8" })
            .sort()
            .map((path) => join("siddhi", path)),
    ];
    for (const path of entries) {
        const file = join(stage, path);
        const stat = lstatSync(file);
        chmodSync(
            file,
            stat.isDirectory() || stat.mode & 0o111 ? 0o755 : 0o644,
        );
        utimesSync(file, 0, 0);
    }
    // Both GNU tar and the macOS system bsdtar support ustar and -T. List
    // directories explicitly rather than depending on filesystem order.
    const flags =
        process.platform === "darwin"
            ? [
                  "--uid",
                  "0",
                  "--gid",
                  "0",
                  "--uname",
                  "root",
                  "--gname",
                  "root",
                  "--no-mac-metadata",
                  "-n",
              ]
            : ["--owner=0", "--group=0", "--numeric-owner", "--no-recursion"];
    execFileSync(
        "tar",
        ["-czf", archive, "--format=ustar", ...flags, "-T", "-"],
        {
            cwd: stage,
            env: { PATH: "/usr/bin:/bin", COPYFILE_DISABLE: "1", LC_ALL: "C" },
            input: entries.join("\n") + "\n",
        },
    );
    writeFileSync(`${archive}.sha256`, `${sha256(archive)}  ${name}\n`);
    renameSync(archive, join(destination, name));
    renameSync(`${archive}.sha256`, join(destination, name + ".sha256"));
    console.log(join(destination, name));
}

const destination = process.argv[2];
if (!destination || !isAbsolute(destination) || process.argv.length !== 3)
    throw new Error("用法：node scripts/release/package.ts 绝对输出目录");
if (!archives[target]) throw new Error(`不支持的分发平台：${target}`);
mkdirSync(destination, { recursive: true });
const stage = mkdtempSync(join(destination, ".package-"));
try {
    const dest = join(stage, "siddhi");
    const node = await installNode(stage, dest);
    const postgres = installPostgres(dest, 19);
    const upgradeSource = installPostgres(dest, 18);
    const web = installApp(dest);
    const npm = copyDependencies(root, dest, target);
    installLaunchers(dest);
    const executables = [...files(dest)].filter(
        (file) => lstatSync(join(dest, file)).mode & 0o111,
    );
    const manifest = {
        target,
        minimumGlibc: process.platform === "linux" ? "2.36" : undefined,
        node,
        postgres,
        upgradeSource,
        web,
        npm,
        nativeAddons: 0,
        executables,
    };
    writeFileSync(
        join(dest, "manifest.json"),
        JSON.stringify(manifest, null, 2) + "\n",
    );
    writeFileSync(join(dest, "SHA256SUMS"), checksums(dest));
    pack(stage, dest, destination);
} finally {
    rmSync(stage, { recursive: true, force: true });
}

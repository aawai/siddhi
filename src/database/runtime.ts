import { hash } from "node:crypto";
import {
    accessSync,
    constants,
    lstatSync,
    readFileSync,
    readdirSync,
    readlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
    pgDistribution,
    pgTarget,
    type PgMajor,
    type PgTarget,
} from "./distributions.ts";

export function pgRootFor(pgMajor: PgMajor) {
    if (pgMajor !== 19 && pgMajor !== 18)
        throw new Error("PostgreSQL 主版本不受支持。");
    return resolve(import.meta.dirname, `../../.runtime/pg${pgMajor}`);
}

export const pgRoot = pgRootFor(19);
export const tools = [
    "initdb",
    "postgres",
    "pg_ctl",
    "pg_controldata",
    "pg_isready",
    "pg_dump",
    "pg_restore",
    "psql",
    "createdb",
] as const;

type Tool = (typeof tools)[number];
let target: PgTarget | undefined;

export function requirePlatform() {
    if (target) return target;
    const report =
        process.platform === "linux"
            ? (process.report.getReport() as {
                  header?: { glibcVersionRuntime?: string };
              })
            : undefined;
    target = pgTarget(
        process.platform,
        process.arch,
        report?.header?.glibcVersionRuntime,
    );
    return target;
}

interface Manifest {
    packages: { name: string; versionInfo: string; licenseDeclared: string }[];
    files: {
        fileName: string;
        checksums: { algorithm: string; checksumValue: string }[];
    }[];
}

export function verifyManifest(bytes: Buffer, pgMajor: PgMajor = 19) {
    const { manifestHash, version, distribution } = pgDistribution(
        requirePlatform(),
        pgMajor,
    );
    if (hash("sha256", bytes) !== manifestHash) {
        throw new Error("PostgreSQL 许可清单校验失败。");
    }
    const manifest: Manifest = JSON.parse(bytes.toString());
    const pg = manifest.packages.find((pkg) => pkg.name === "PostgreSQL");
    if (
        pg?.versionInfo !== version.slice(0, -2) ||
        pg.licenseDeclared !== "PostgreSQL"
    ) {
        throw new Error("PostgreSQL 许可声明不匹配。");
    }
    const checksums = new Map<string, string>();
    for (const file of manifest.files) {
        const digest = file.checksums.find(
            (item) => item.algorithm === "SHA256",
        );
        if (!digest || !file.fileName.startsWith(`${distribution}/`)) {
            throw new Error("PostgreSQL 文件清单不完整。");
        }
        checksums.set(
            file.fileName.slice(distribution.length + 1),
            digest.checksumValue,
        );
    }
    return checksums;
}

function verifyFile(
    root: string,
    path: string,
    checksums: Map<string, string>,
) {
    const file = join(root, path);
    if (
        !lstatSync(file).isFile() ||
        hash("sha256", readFileSync(file)) !== checksums.get(path)
    ) {
        throw new Error(`PostgreSQL 文件校验失败：${path}`);
    }
}

// SPDX records regular files (including hard links), but not the symlinks
// used by the dynamic loader. Pin those separately to their in-tree siblings.
function libraryLinks(pgMajor: PgMajor) {
    const links = new Map<string, string>();
    for (const [name, abi] of Object.entries({
        ecpg: 6,
        ecpg_compat: 3,
        pgtypes: 3,
        pq: 5,
    })) {
        if (process.platform === "darwin") {
            links.set(`lib/lib${name}.dylib`, `lib${name}.${abi}.dylib`);
        } else {
            const file = `lib${name}.so.${abi}.${pgMajor}`;
            links.set(`lib/lib${name}.so`, file);
            links.set(`lib/lib${name}.so.${abi}`, file);
        }
    }
    if (process.platform === "linux") {
        const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
        links.set(
            `lib/python3.11/_sysconfigdata__linux_${arch}-linux-gnu.py`,
            `_sysconfigdata__${arch}-linux-gnu.py`,
        );
    }
    return links;
}

function loadInstallation(root: string, pgMajor: PgMajor) {
    const { manifestName } = pgDistribution(requirePlatform(), pgMajor);
    const manifest = join(root, manifestName);
    if (!lstatSync(root).isDirectory() || !lstatSync(manifest).isFile()) {
        throw new Error("无法识别 PostgreSQL 安装目录。");
    }
    const checksums = verifyManifest(readFileSync(manifest), pgMajor);
    const links = libraryLinks(pgMajor);
    function inspect(dir: string) {
        for (const entry of readdirSync(join(root, dir), {
            withFileTypes: true,
        })) {
            const path = join(dir, entry.name);
            if (entry.isDirectory()) inspect(path);
            else if (
                entry.isSymbolicLink() &&
                readlinkSync(join(root, path)) === links.get(path)
            ) {
                links.delete(path);
            } else if (entry.isFile() && links.has(path)) {
                // Offline archives materialize only these fixed sibling aliases.
                // Verify each copy against the original signed target.
                const original = join(dir, links.get(path)!);
                const digest = checksums.get(original);
                if (!digest) throw new Error("PostgreSQL 库别名缺少清单记录");
                checksums.set(path, digest);
                links.delete(path);
            } else if (
                !entry.isFile() ||
                (path !== manifestName && !checksums.has(path))
            ) {
                throw new Error(`PostgreSQL 文件校验失败：${path}`);
            }
        }
    }
    inspect("");
    if (links.size || !checksums.has("COPYRIGHT") || !checksums.has("LICENSE"))
        throw new Error("PostgreSQL 分发文件不完整。");
    for (const path of checksums.keys()) verifyFile(root, path, checksums);
    for (const name of tools)
        accessSync(join(root, "bin", name), constants.X_OK);
    return checksums;
}

const installed = new Map<PgMajor, Map<string, string>>();

export function verifyInstallation(root: string, pgMajor: PgMajor = 19) {
    const checksums = loadInstallation(root, pgMajor);
    if (root === pgRootFor(pgMajor)) installed.set(pgMajor, checksums);
    return {
        ...pgDistribution(requirePlatform(), pgMajor),
        files: checksums.size,
    };
}

export function pgBinary(name: Tool, pgMajor: PgMajor = 19): string {
    if (!tools.includes(name)) throw new Error("PostgreSQL 工具不受支持。");
    const root = pgRootFor(pgMajor);
    const checksums = installed.get(pgMajor);
    if (checksums) verifyFile(root, `bin/${name}`, checksums);
    else installed.set(pgMajor, loadInstallation(root, pgMajor));
    const path = join(root, "bin", name);
    accessSync(path, constants.X_OK);
    return path;
}

import { hash } from "node:crypto";
import { accessSync, constants, lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const pgRoot = resolve(import.meta.dirname, "../../.runtime/pg19");
export const distribution = "postgresql-19.0.0-x86_64-unknown-linux-gnu";
export const manifestName = `${distribution}.tar.gz.spdx.json`;
const manifestHash =
    "8d7ae17262a8137ee1d9df33ebab98852b96d117aca23dae907cf37be0e4db94";
const tools = [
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

export function requirePlatform() {
    if (process.platform !== "linux" || process.arch !== "x64") {
        throw new Error("当前 PostgreSQL 安装包仅支持 Linux x86_64。");
    }
}

interface Manifest {
    packages: { name: string; versionInfo: string; licenseDeclared: string }[];
    files: {
        fileName: string;
        checksums: { algorithm: string; checksumValue: string }[];
    }[];
}

export function verifyManifest(bytes: Buffer) {
    if (hash("sha256", bytes) !== manifestHash) {
        throw new Error("PostgreSQL 许可清单校验失败。");
    }
    const manifest: Manifest = JSON.parse(bytes.toString());
    const pg = manifest.packages.find((pkg) => pkg.name === "PostgreSQL");
    if (pg?.versionInfo !== "19.0" || pg.licenseDeclared !== "PostgreSQL") {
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

function loadInstallation(root: string) {
    if (
        !lstatSync(root).isDirectory() ||
        !lstatSync(join(root, "bin")).isDirectory()
    ) {
        throw new Error("无法识别 PostgreSQL 安装目录。");
    }
    const checksums = verifyManifest(readFileSync(join(root, manifestName)));
    verifyFile(root, "COPYRIGHT", checksums);
    verifyFile(root, "LICENSE", checksums);
    return checksums;
}

export function verifyInstallation(root: string) {
    const checksums = loadInstallation(root);
    for (const path of checksums.keys()) verifyFile(root, path, checksums);
    for (const name of tools)
        accessSync(join(root, "bin", name), constants.X_OK);
}

let installed: Map<string, string> | undefined;

export function pgBinary(name: Tool): string {
    requirePlatform();
    installed ??= loadInstallation(pgRoot);
    verifyFile(pgRoot, `bin/${name}`, installed);
    const path = join(pgRoot, "bin", name);
    accessSync(path, constants.X_OK);
    return path;
}

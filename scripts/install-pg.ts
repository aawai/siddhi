import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { lstatSync } from "node:fs";
import {
    mkdir,
    mkdtemp,
    readFile,
    rename,
    rm,
    writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import {
    distribution,
    manifestName,
    pgRoot,
    requirePlatform,
    verifyInstallation,
    verifyManifest,
} from "../src/database/runtime.ts";

const release =
    "https://github.com/theseus-rs/postgresql-binaries/releases/download/19.0.0";
const archiveHash =
    "ec7044fb9e2f1126383a869e463c8028d403d161c6a4a88501f43ca64112b623";

async function artifact(name: string, source?: string) {
    if (source !== undefined) return readFile(join(source, name));
    const response = await fetch(`${release}/${name}`);
    if (!response.ok)
        throw new Error(`PostgreSQL 下载失败：HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
}

export async function installPg(root: string, source?: string) {
    requirePlatform();
    if (lstatSync(root, { throwIfNoEntry: false })) {
        verifyInstallation(root);
        return;
    }
    const manifest = await artifact(manifestName, source);
    verifyManifest(manifest);
    const archive = await artifact(`${distribution}.tar.gz`, source);
    if (hash("sha256", archive) !== archiveHash) {
        throw new Error("PostgreSQL 压缩包校验失败。");
    }

    const parent = dirname(root);
    await mkdir(parent, { recursive: true });
    const stage = await mkdtemp(join(parent, ".pg19-"));
    try {
        execFileSync("tar", ["-xzf", "-", "-C", stage], { input: archive });
        const extracted = join(stage, distribution);
        await writeFile(join(extracted, manifestName), manifest);
        verifyInstallation(extracted);
        if (lstatSync(root, { throwIfNoEntry: false })) {
            throw new Error("PostgreSQL 安装目录已存在，未覆盖。");
        }
        await rename(extracted, root);
    } finally {
        await rm(stage, { recursive: true, force: true });
    }
}

if (import.meta.main) {
    try {
        await installPg(pgRoot, process.env.SIDDHI_PG_ARCHIVE_DIR);
        console.log("PostgreSQL 19.0 安装校验通过。");
    } catch (error) {
        console.error(
            error instanceof Error && error.message.startsWith("PostgreSQL")
                ? error.message
                : "PostgreSQL 安装失败，请检查安装目录、分发文件和系统环境。",
        );
        process.exitCode = 1;
    }
}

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
import { pgDistribution, type PgMajor } from "../src/database/distributions.ts";
import {
    pgRootFor,
    requirePlatform,
    tools,
    verifyInstallation,
    verifyManifest,
} from "../src/database/runtime.ts";

const env = { LC_ALL: "C", PATH: "/usr/bin:/bin" };

async function artifact(version: string, name: string, source?: string) {
    if (source !== undefined) return readFile(join(source, name));
    const response = await fetch(
        `https://github.com/theseus-rs/postgresql-binaries/releases/download/${version}/${name}`,
    );
    if (!response.ok)
        throw new Error(`PostgreSQL 下载失败：HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
}

function verifyToolbox(root: string, pgMajor: PgMajor) {
    const report = verifyInstallation(root, pgMajor);
    for (const tool of tools) {
        const version = execFileSync(join(root, "bin", tool), ["--version"], {
            env,
            encoding: "utf8",
            timeout: 5000,
        });
        if (
            !version
                .trim()
                .endsWith(` (PostgreSQL) ${report.version.slice(0, -2)}`)
        )
            throw new Error(`PostgreSQL 工具版本不符：${tool}`);
    }
    return report;
}

export async function installPg(
    root: string,
    source?: string,
    pgMajor: PgMajor = 19,
) {
    const { version, distribution, manifestName, archiveHash } = pgDistribution(
        requirePlatform(),
        pgMajor,
    );
    if (lstatSync(root, { throwIfNoEntry: false }))
        return verifyToolbox(root, pgMajor);
    const manifest = await artifact(version, manifestName, source);
    verifyManifest(manifest, pgMajor);
    const archive = await artifact(version, `${distribution}.tar.gz`, source);
    if (hash("sha256", archive) !== archiveHash) {
        throw new Error("PostgreSQL 压缩包校验失败。");
    }

    const parent = dirname(root);
    await mkdir(parent, { recursive: true });
    const stage = await mkdtemp(join(parent, `.pg${pgMajor}-`));
    try {
        // Set cwd rather than relying on positional -C handling in BSD tar.
        execFileSync("/usr/bin/tar", ["-xzf", "-"], {
            cwd: stage,
            input: archive,
            env,
        });
        const extracted = join(stage, distribution);
        await writeFile(join(extracted, manifestName), manifest, {
            flag: "wx",
        });
        const report = verifyToolbox(extracted, pgMajor);
        if (lstatSync(root, { throwIfNoEntry: false })) {
            throw new Error("PostgreSQL 安装目录已存在，未覆盖。");
        }
        await rename(extracted, root);
        return report;
    } finally {
        await rm(stage, { recursive: true, force: true });
    }
}

if (import.meta.main) {
    try {
        const arg = process.argv[2];
        if (process.argv.length > 3 || (arg && arg !== "18" && arg !== "19"))
            throw new Error("PostgreSQL 主版本仅可指定 18 或 19。");
        const pgMajor = arg === "18" ? 18 : 19;
        const report = await installPg(
            pgRootFor(pgMajor),
            process.env.SIDDHI_PG_ARCHIVE_DIR,
            pgMajor,
        );
        console.log(
            `${report.distribution} 安装校验通过：${report.files} 个文件。`,
        );
    } catch (error) {
        console.error(
            error instanceof Error && error.message.startsWith("PostgreSQL")
                ? error.message
                : "PostgreSQL 安装失败，请检查安装目录、分发文件和系统环境。",
        );
        process.exitCode = 1;
    }
}

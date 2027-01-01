import { createHash } from "node:crypto";
import {
    accessSync,
    closeSync,
    constants,
    lstatSync,
    openSync,
    readFileSync,
    readSync,
    readdirSync,
} from "node:fs";
import { join, resolve } from "node:path";

const buffer = Buffer.allocUnsafe(256 * 1024);

export function sha256(path: string) {
    const file = openSync(path, "r");
    const digest = createHash("sha256");
    try {
        let length;
        while ((length = readSync(file, buffer)))
            digest.update(buffer.subarray(0, length));
        return digest.digest("hex");
    } finally {
        closeSync(file);
    }
}

// Enumerate the actual tree, not paths supplied by an untrusted checksum file.
export function* files(root: string, dir = ""): Generator<string> {
    for (const name of readdirSync(join(root, dir)).sort()) {
        const path = join(dir, name);
        const stat = lstatSync(join(root, path));
        if (/[\r\n\\]/.test(name) || /\.node$/i.test(name))
            throw new Error(`不允许的分发文件：${path}`);
        if (stat.isDirectory()) yield* files(root, path);
        else if (stat.isFile()) yield path;
        else throw new Error(`非普通分发文件：${path}`);
    }
}

export function checksums(root: string) {
    let sums = "";
    for (const path of files(root)) {
        // Reylo owns this generated cache; only .reylo/queries is distributed.
        if (path === "SHA256SUMS" || path.startsWith("reylo/.cache/")) continue;
        sums += `${sha256(join(root, path))}  ${path}\n`;
    }
    return sums;
}

export function verify(root: string) {
    if (checksums(root) !== readFileSync(join(root, "SHA256SUMS"), "utf8"))
        throw new Error("安装文件校验失败，请重新核对原压缩包并解压至空目录。");
    const manifest = JSON.parse(
        readFileSync(join(root, "manifest.json"), "utf8"),
    );
    if (
        manifest.target !== `${process.platform}-${process.arch}` ||
        manifest.node.version !== process.versions.node
    )
        throw new Error("安装包与当前平台或运行时不匹配。");
    for (const path of manifest.executables) {
        accessSync(join(root, path), constants.X_OK);
    }
    console.log(`悉地 ${manifest.target} 安装文件校验通过。`);
}

if (import.meta.main) verify(resolve(import.meta.dirname, "../.."));

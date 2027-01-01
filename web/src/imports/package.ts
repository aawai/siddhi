import type { FileEntry } from "@zip.js/zip.js";
import { z } from "zod";
import { attachmentInfo, chunkBytes } from "../../../shared/attachments.ts";
import {
    importMaterial,
    reviewExport,
    searcherManifest,
    type ImportMaterial,
    type SearcherNote,
} from "../../../shared/imports.ts";
import { maxRequestBytes } from "../../../shared/http.ts";
import { ApiError, type ApiClient } from "../api.ts";
import { uuid } from "../uuid.ts";

const packageLimit = 500 * 1024 * 1024;
const zipOptions = {
    useWebWorkers: false,
    checkCrc32: true,
    checkLocalFilename: true,
};
function fail(message: string): never {
    throw new ApiError(422, { code: "INVALID_PACKAGE", message, details: {} });
}
function decode(bytes: Uint8Array) {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes,
    );
}
async function text(entry: FileEntry | undefined, limit: number) {
    if (!entry || entry.uncompressedSize > limit)
        fail("文件缺失或内容超限，请选择完整的小型脱敏导出包");
    const bytes = new Uint8Array(entry.uncompressedSize);
    let offset = 0;
    await entry.getData(
        new WritableStream<Uint8Array>({
            write(chunk) {
                bytes.set(chunk, offset);
                offset += chunk.byteLength;
            },
        }),
        zipOptions,
    );
    if (offset !== bytes.length) fail("文件与清单长度不符");
    return decode(bytes);
}
export type Package = {
    choices: string[];
    read: (index: number) => Promise<ImportMaterial>;
    files: Map<string, FileEntry>;
    close: () => Promise<void>;
};
export async function openPackage(file: File): Promise<Package> {
    if (file.size > packageLimit) fail("导出包不能超过 500 MiB");
    const files = new Map<string, FileEntry>();
    if (file.name.toLowerCase().endsWith(".json")) {
        if (file.size > maxRequestBytes)
            fail("审核材料不能超过 1 MiB，请分批导出");
        const review = reviewExport.parse(
            JSON.parse(decode(new Uint8Array(await file.arrayBuffer()))),
        );
        return {
            choices: [
                `${review.title} · ${review.items.length} 条现行，${review.removedItems.length} 条已撤下`,
            ],
            files,
            read: async () => ({ source: "spec-clarify", review }),
            close: async () => {},
        };
    }
    // Browser-only optional codecs must not load with the workspace shell.
    const { BlobReader, ZipReader } = await import("@zip.js/zip.js");
    const zip = new ZipReader(new BlobReader(file), {
        strictness: "strict",
        checkAmbiguity: true,
    });
    try {
        let count = 0,
            bytes = 0;
        const names = new Set<string>();
        for await (const entry of zip.getEntriesGenerator()) {
            const key = entry.filename
                .normalize("NFC")
                .toLowerCase()
                .replace(/\/$/, "");
            bytes += entry.uncompressedSize;
            if (
                ++count > 10000 ||
                bytes > packageLimit ||
                !Number.isSafeInteger(bytes)
            )
                fail("解压后不能超过 500 MiB 或 10000 个文件");
            if (
                entry.encrypted ||
                entry.symlink ||
                key.length > 2048 ||
                /[\\:\p{Cc}]/u.test(key) ||
                names.has(key)
            )
                fail("压缩包包含重复、不安全或加密的文件");
            names.add(key);
            if (!entry.directory) files.set(entry.filename, entry);
        }
        const manifest = searcherManifest.parse(
            JSON.parse(
                await text(files.get("documents.json"), 32 * 1024 * 1024),
            ),
        );
        const docs = manifest.documents;
        const ids = new Set(docs.map((d) => d.id));
        const folders = new Map(
            manifest.directories.map((d) => [d.id, d.path]),
        );
        const claimed = new Set<string>();
        function claim(path: string) {
            const key = path.normalize("NFC").toLowerCase();
            if (claimed.has(key)) fail("清单中存在重复路径");
            claimed.add(key);
        }
        if (
            ids.size !== docs.length ||
            folders.size !== manifest.directories.length
        )
            fail("清单中存在重复编号");
        const parent = (path: string) => path.slice(0, path.lastIndexOf("/"));
        for (const folder of manifest.directories) {
            claim(folder.path);
            if (
                parent(folder.path) !==
                (folder.parentId ? folders.get(folder.parentId) : "notes")
            )
                fail("目录层级与清单不符");
        }
        for (const doc of docs) {
            claim(doc.path);
            if (
                parent(doc.path) !==
                    (doc.directoryId
                        ? folders.get(doc.directoryId)
                        : "notes") ||
                doc.links.some(
                    (link) =>
                        link &&
                        "documentId" in link &&
                        !ids.has(link.documentId),
                )
            )
                fail("文档或链接与清单不符");
            for (const asset of doc.assets) {
                claim(asset.path);
                if (
                    parent(asset.path) !== parent(doc.path) + "/assets" ||
                    (asset.listed && !asset.mounted)
                )
                    fail("附件位置与清单不符");
            }
        }
        return {
            files,
            choices: docs.map(
                (doc) => `${doc.path} · 附件 ${doc.assets.length} 份`,
            ),
            close: () => zip.close(),
            read: async (index) => {
                const document = docs[index];
                const markdown = await text(
                    files.get(document.path),
                    maxRequestBytes,
                );
                return importMaterial.parse({
                    source: "searcher",
                    version: manifest.version,
                    document,
                    markdown,
                });
            },
        };
    } catch (error) {
        await zip.close();
        throw error;
    }
}

const progress = z.strictObject({ received: z.int().nonnegative() });
export async function transfer(
    api: ApiClient,
    documentId: string,
    asset: SearcherNote["assets"][number],
    entry: FileEntry,
    operations: Map<string, string>,
) {
    if (entry.uncompressedSize !== asset.size)
        fail("附件大小与清单不符，未上传");
    const operationId = operations.get(asset.path) ?? uuid();
    operations.set(asset.path, operationId);
    const start = await api.post(
        "/attachments",
        {
            operationId,
            documentId,
            name: asset.name,
            bytes: asset.size,
            mime: asset.mimeType,
            expectedDigest: asset.sha256,
        },
        attachmentInfo,
    );
    if (start.digest === asset.sha256) return;
    const path = "/attachments/" + start.id;
    let offset = 0;
    await entry.getData(
        new WritableStream<Uint8Array<ArrayBuffer>>({
            async write(chunk) {
                if (offset + chunk.byteLength > asset.size)
                    fail("附件超出清单长度，未发布");
                for (let i = 0; i < chunk.length;) {
                    const n = Math.min(
                        chunk.length - i,
                        chunkBytes,
                        offset < start.received
                            ? start.received - offset
                            : Infinity,
                    );
                    const result = await api.post(
                        path + "/chunks?offset=" + offset,
                        new Blob([chunk.subarray(i, i + n)]),
                        progress,
                    );
                    offset += n;
                    i += n;
                    if (result.received < offset) fail("分片尚未收齐，请重试");
                }
            },
        }),
        zipOptions,
    );
    if (offset !== asset.size) fail("未收齐附件，未发布");
    const result = await api.post(
        path + "/complete",
        {},
        attachmentInfo,
        undefined,
        AbortSignal.timeout(120000),
    );
    if (result.digest !== asset.sha256) fail("受管附件与预期摘要不符");
}

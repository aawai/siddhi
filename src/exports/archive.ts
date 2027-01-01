import { createHash } from "node:crypto";
import type { ExportManifest } from "../../shared/exports.ts";
import { objectPath, privateFile } from "../attachments/files.ts";

const zeros = Buffer.alloc(1024);
function padding(bytes: number) {
    return zeros.subarray(0, (512 - (bytes % 512)) % 512);
}
// Only ASCII paths constructed from fixed names, numbers and database IDs.
// Original upload names are data in the index, never filesystem components.
function header(path: string, bytes: number, type = "0") {
    if (
        path.length > 100 ||
        !/^[a-zA-Z0-9_/.-]+$/.test(path) ||
        path.startsWith("/") ||
        path.includes("..")
    )
        throw new Error("INVALID_EXPORT_PATH");
    const block = Buffer.alloc(512);
    block.write(path);
    block.write("0000600\0" + "0000000\0" + "0000000\0", 100);
    block.write(bytes.toString(8).padStart(11, "0"), 124);
    block.write("00000000000\0        " + type, 136);
    block.write("ustar\0" + "00", 257);
    const sum = block.reduce((n, byte) => n + byte, 0);
    block.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    return block;
}
function* entry(path: string, data: Buffer) {
    yield header(path, data.length);
    if (data.length) yield data;
    if (data.length % 512) yield padding(data.length);
}
export function* textFile(
    manifest: ExportManifest,
    path: string,
    text: string,
) {
    const data = Buffer.from(text);
    manifest.files.push({
        path,
        bytes: data.length,
        sha256: createHash("sha256").update(data).digest("hex"),
    });
    yield* entry(path, data);
}
export async function* attachment(
    manifest: ExportManifest,
    root: string,
    { id, digest, bytes }: { id: string; digest: string; bytes: number },
) {
    const path = `attachments/${id}`;
    const file = await privateFile(await objectPath(root, digest));
    try {
        if ((await file.stat()).size !== bytes)
            throw new Error("OBJECT_SIZE_MISMATCH");
        // USTAR's eleven octal digits stop one byte short of 8 GiB. POSIX
        // extended headers supply the actual size for larger objects.
        if (bytes >= 2 ** 33) {
            const record = ` size=${bytes}\n`;
            const data = Buffer.from(`${record.length + 2}${record}`);
            yield header(`PaxHeaders/${id}`, data.length, "x");
            yield data;
            yield padding(data.length);
            yield header(path, 0);
        } else yield header(path, bytes);
        const hash = createHash("sha256");
        let received = 0;
        for await (const chunk of file.createReadStream({
            autoClose: false,
            end: bytes - 1,
        })) {
            received += chunk.length;
            hash.update(chunk);
            yield chunk as Buffer;
        }
        if (received !== bytes || hash.digest("hex") !== digest)
            throw new Error("OBJECT_DIGEST_MISMATCH");
        manifest.files.push({ path, bytes, sha256: digest });
        if (bytes % 512) yield padding(bytes);
    } finally {
        await file.close();
    }
}
export function* finish(manifest: ExportManifest) {
    yield* entry("manifest.json", Buffer.from(JSON.stringify(manifest)));
    yield zeros;
}

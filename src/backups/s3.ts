import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import http from "node:http";
import https from "node:https";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import { AwsV4Signer } from "aws4fetch";
import { failure } from "../database/storage.ts";
import type { ArchiveFile, ArchiveStore, S3Target } from "./target-spec.ts";
import { verifyStream } from "./transfers.ts";

const minimumPart = 8 * 1024 ** 2;
const uploadError = () => failure("BACKUP_UPLOAD_FAILED");
type Payload = Pick<ArchiveFile, "bytes" | "digest"> & {
    path: string;
    start: number;
};

// S3 control replies are small. Multipart completion can carry an error in
// an HTTP 200 response, so drain and check the document, not just the status.
async function reply(input: http.IncomingMessage) {
    let data = "";
    input.setEncoding("utf8");
    for await (const chunk of input) {
        data += chunk;
        if (data.length > 65536) throw uploadError();
    }
    return data;
}

export async function s3Store(
    target: S3Target,
    installationId: string,
    backupId: string,
): Promise<ArchiveStore> {
    const {
        bucket,
        prefix,
        region,
        accessKeyId,
        secretAccessKey,
        sessionToken,
    } = target;
    const root =
        "/" +
        bucket +
        "/" +
        (prefix ? prefix + "/" : "") +
        installationId +
        "/" +
        backupId +
        "/";
    const cache = new Map<string, ArrayBuffer>();
    async function exchange(
        name: string,
        verb: "GET" | "PUT" | "POST" | "DELETE",
        payload?: Payload | string,
        query?: Record<string, string>,
    ) {
        const path = new URL(root + name, target.endpoint);
        if (query) path.search = new URLSearchParams(query).toString();
        const body = typeof payload === "string" ? payload : "";
        const part = typeof payload === "object" ? payload : undefined;
        const headers: Record<string, string> = {};
        if (verb === "POST" || verb === "PUT") {
            headers["content-length"] = String(
                part?.bytes ?? Buffer.byteLength(body),
            );
            headers["x-amz-content-sha256"] =
                part?.digest ?? createHash("sha256").update(body).digest("hex");
            if (!query || body) headers["if-none-match"] = "*";
            if (body) headers["content-type"] = "application/xml";
        }
        const signed = await new AwsV4Signer({
            url: path.href,
            method: verb,
            service: "s3",
            region,
            accessKeyId,
            secretAccessKey,
            sessionToken,
            cache,
            headers,
        }).sign();
        // Exactly one direct request. Never forward credentials to a redirect
        // or replay a write when the response is unknown.
        const client = signed.url.protocol === "https:" ? https : http;
        const request = client.request(signed.url, {
            method: verb,
            headers: Object.fromEntries(signed.headers),
            agent: false,
            rejectUnauthorized: true,
            timeout: 30_000,
            signal: AbortSignal.timeout(30 * 60_000),
        });
        const failed = () =>
            verb === "GET" ? failure("BACKUP_DOWNLOAD_FAILED") : uploadError();
        const response = new Promise<http.IncomingMessage>(
            (resolve, reject) => {
                request.on("error", () => reject(failed()));
                request.once("timeout", () => request.destroy(failed()));
                request.once("upgrade", (_, socket) => {
                    socket.destroy();
                    reject(failed());
                });
                request.once("response", (input) => {
                    if (input.statusCode === (verb === "DELETE" ? 204 : 200)) {
                        input.setTimeout(30_000, () => input.destroy(failed()));
                        return resolve(input);
                    }
                    input.destroy();
                    reject(failed());
                });
            },
        );
        try {
            if (!part || !part.bytes) {
                request.end(body);
                return await response;
            }
            const [input] = await Promise.all([
                response,
                pipeline(
                    createReadStream(part.path, {
                        start: part.start,
                        end: part.start + part.bytes - 1,
                    }),
                    request,
                ),
            ]);
            return input;
        } catch {
            request.destroy();
            throw failed();
        }
    }
    async function multipart(file: ArchiveFile) {
        const size = Math.max(minimumPart, Math.ceil(file.bytes / 10_000));
        if (size > 5 * 1024 ** 3) throw uploadError();
        const init = await reply(
            await exchange(file.name, "POST", undefined, { uploads: "" }),
        );
        const uploadId =
            /<UploadId>([A-Za-z0-9._+~/:=-]{1,4096})<\/UploadId>/.exec(
                init,
            )?.[1];
        if (!uploadId) throw uploadError();
        try {
            const parts: string[] = [];
            for (let start = 0; start < file.bytes; start += size) {
                const bytes = Math.min(size, file.bytes - start);
                // Sign the exact range without buffering a part or the dump.
                const hash = createHash("sha256");
                for await (const chunk of createReadStream(file.path, {
                    start,
                    end: start + bytes - 1,
                }))
                    hash.update(chunk);
                const partNumber = String(parts.length + 1);
                const ack = await exchange(
                    file.name,
                    "PUT",
                    {
                        path: file.path,
                        start,
                        bytes,
                        digest: hash.digest("hex"),
                    },
                    { partNumber, uploadId },
                );
                await reply(ack);
                const tag = ack.headers.etag;
                if (!tag || !/^"?[a-zA-Z0-9._+/:=-]{1,512}"?$/.test(tag))
                    throw uploadError();
                parts.push(
                    "<Part><PartNumber>" +
                        partNumber +
                        "</PartNumber><ETag>" +
                        tag +
                        "</ETag></Part>",
                );
            }
            const xml =
                "<CompleteMultipartUpload>" +
                parts.join("") +
                "</CompleteMultipartUpload>";
            const result = await reply(
                await exchange(file.name, "POST", xml, { uploadId }),
            );
            if (
                !/<CompleteMultipartUploadResult(?:\s|>)/.test(result) ||
                /<Error(?:\s|>)/.test(result)
            )
                throw uploadError();
        } catch {
            // Discard only this incomplete upload; a completed object (lost
            // response) stays unsealed, never a replacement for a good copy.
            try {
                await reply(
                    await exchange(file.name, "DELETE", undefined, {
                        uploadId,
                    }),
                );
            } catch {
                /* Lifecycle expiry covers unavailable storage. */
            }
            throw uploadError();
        }
    }
    async function open(name: string) {
        try {
            const input = await exchange(name, "GET");
            const output = new PassThrough();
            input.once("error", () =>
                output.destroy(failure("BACKUP_DOWNLOAD_FAILED")),
            );
            output.once("close", () => input.destroy());
            return input.pipe(output);
        } catch {
            throw failure("BACKUP_DOWNLOAD_FAILED");
        }
    }
    return {
        open,
        async publish(files) {
            try {
                for (const file of files) {
                    if (file.bytes > minimumPart) await multipart(file);
                    else
                        await reply(
                            await exchange(file.name, "PUT", {
                                ...file,
                                start: 0,
                            }),
                        );
                    await verifyStream(await open(file.name), file);
                }
            } catch {
                throw uploadError();
            }
        },
    };
}

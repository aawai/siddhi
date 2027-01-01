import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { s3Store } from "../../src/backups/s3.ts";
import type { ArchiveFile } from "../../src/backups/target-spec.ts";

async function listen(t: TestContext, handle: RequestListener) {
    const server = createServer(handle);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server[Symbol.asyncDispose]());
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return `http://127.0.0.1:${address.port}`;
}

async function fixture(t: TestContext, handle: RequestListener) {
    const folder = await mkdtemp(join(tmpdir(), "siddhi-s3-"));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const installation = randomUUID();
    const backup = randomUUID();
    const sessionToken = randomUUID();
    const store = await s3Store(
        {
            type: "s3",
            signingKey: randomBytes(32).toString("hex"),
            endpoint: await listen(t, handle),
            bucket: "archives",
            prefix: "team",
            region: "fixture-region",
            accessKeyId: randomUUID(),
            secretAccessKey: randomUUID(),
            sessionToken,
        },
        installation,
        backup,
    );
    const files: ArchiveFile[] = [];
    for (const name of ["data.dump", "manifest.json", "seal.json"]) {
        const data =
            name === "data.dump" ? randomBytes(256 * 1024) : Buffer.from("{}");
        const path = join(folder, name);
        await writeFile(path, data);
        files.push({
            name,
            path,
            bytes: data.length,
            digest: createHash("sha256").update(data).digest("hex"),
        });
    }
    return {
        store,
        files,
        sessionToken,
        key: `/archives/team/${installation}/${backup}/data.dump`,
    };
}

test("S3 redirects never receive credentials or archive data", async (t) => {
    let forwarded = false;
    const destination = await listen(t, (req, res) => {
        forwarded = true;
        req.resume();
        res.end();
    });
    const methods: string[] = [];
    const { store, files } = await fixture(t, (req, res) => {
        methods.push(req.method!);
        req.resume();
        res.writeHead(307, { location: destination + "/elsewhere" });
        res.end("private response");
    });
    await assert.rejects(store.open("data.dump"), {
        message: "BACKUP_DOWNLOAD_FAILED",
        cause: undefined,
    });
    await assert.rejects(store.publish(files), {
        message: "BACKUP_UPLOAD_FAILED",
        cause: undefined,
    });
    assert.deepEqual(methods, ["GET", "PUT"]);
    assert.equal(forwarded, false);
});

test("S3 cannot seal a copy whose bytes disagree with a successful PUT and matching metadata", async (t) => {
    const requests: string[] = [];
    const { store, files, key, sessionToken } = await fixture(t, (req, res) => {
        requests.push(`${req.method} ${req.url}`);
        assert.equal(req.headers["x-amz-security-token"], sessionToken);
        assert.match(
            req.headers.authorization!,
            /\/fixture-region\/s3\/aws4_request/,
        );
        const file = files[0];
        if (req.method === "PUT") {
            assert.equal(req.headers["if-none-match"], "*");
            assert.equal(req.headers["x-amz-content-sha256"], file.digest);
            assert.equal(req.headers["content-length"], String(file.bytes));
            const hash = createHash("sha256");
            req.on("data", (chunk) => hash.update(chunk));
            req.on("end", () => {
                assert.equal(hash.digest("hex"), file.digest);
                res.end();
            });
        } else {
            res.setHeader(
                "x-amz-checksum-sha256",
                Buffer.from(file.digest, "hex").toString("base64"),
            );
            res.end(Buffer.alloc(file.bytes));
        }
    });
    await assert.rejects(store.publish(files), {
        code: "BACKUP_UPLOAD_FAILED",
        cause: undefined,
    });
    assert.deepEqual(requests, [`PUT ${key}`, `GET ${key}`]);
});

test("a truncated S3 download fails safely even after headers have arrived", async (t) => {
    const { store } = await fixture(t, (_, res) => {
        res.writeHead(200, { "content-length": 1024 });
        res.end(Buffer.alloc(10));
    });
    const stream = await store.open("data.dump");
    await assert.rejects(stream.toArray(), {
        code: "BACKUP_DOWNLOAD_FAILED",
        cause: undefined,
    });
});

test("an interrupted S3 PUT is never retried or followed by a seal", async (t) => {
    const requests: string[] = [];
    const { store, files, key } = await fixture(t, (req) => {
        requests.push(`${req.method} ${req.url}`);
        req.once("data", () => req.destroy());
    });
    await assert.rejects(store.publish(files), {
        code: "BACKUP_UPLOAD_FAILED",
        cause: undefined,
    });
    assert.deepEqual(requests, [`PUT ${key}`]);
});

for (const mode of ["disconnect", "embedded-error"])
    test("S3 multipart: stop, abort and never seal on " + mode, async (t) => {
        const trace: string[] = [];
        const { files, store, key } = await fixture(t, (req, res) => {
            const url = new URL(req.url!, "http://127.0.0.1");
            assert.equal(url.pathname, key);
            const query = url.searchParams;
            if (query.has("uploads")) {
                trace.push("init");
                assert.equal(req.method, "POST");
                req.resume();
                res.end(
                    "<InitiateMultipartUploadResult><UploadId>local-123</UploadId></InitiateMultipartUploadResult>",
                );
                return;
            }
            assert.equal(query.get("uploadId"), "local-123");
            if (req.method === "DELETE") {
                trace.push("abort");
                req.resume();
                res.writeHead(204);
                res.end();
                return;
            }
            if (req.method === "PUT") {
                const part = query.get("partNumber")!;
                trace.push(part);
                if (part === "2" && mode === "disconnect") {
                    req.once("data", () => req.destroy());
                    return;
                }
                const hash = createHash("sha256");
                req.on("data", (chunk) => hash.update(chunk));
                req.on("end", () => {
                    assert.equal(
                        hash.digest("hex"),
                        req.headers["x-amz-content-sha256"],
                    );
                    res.setHeader("ETag", '"part-' + part + '"');
                    res.end();
                });
                return;
            }
            assert.equal(req.method, "POST");
            assert.equal(req.headers["if-none-match"], "*");
            trace.push("complete");
            req.resume();
            res.end(
                "<?xml version='1.0'?><Error><Code>InternalError</Code></Error>",
            );
        });
        const file = files[0];
        const bytes = randomBytes(8 * 1024 ** 2 + 1024);
        await writeFile(file.path, bytes);
        file.bytes = bytes.length;
        file.digest = createHash("sha256").update(bytes).digest("hex");
        await assert.rejects(store.publish(files), {
            code: "BACKUP_UPLOAD_FAILED",
            cause: undefined,
        });
        assert.deepEqual(
            trace,
            mode === "disconnect"
                ? ["init", "1", "2", "abort"]
                : ["init", "1", "2", "complete", "abort"],
        );
    });

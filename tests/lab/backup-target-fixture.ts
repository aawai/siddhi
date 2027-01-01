import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { createServer, request } from "node:http";
import { createServer as reserve, type Server } from "node:net";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import type { S3Target } from "../../src/backups/target-spec.ts";

const host = "127.0.0.1";
const bucket = "siddhi-archive";

async function listen(server: Server, port: number) {
    server.listen(port, host);
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return address.port;
}

// Mini advertises each component's gRPC listener at its HTTP port + 10000.
// Reserve the entire set together; never start on a known occupied port.
async function miniPorts() {
    const ports: Record<string, number> = {};
    const reservations: Server[] = [];
    try {
        for (const name of ["master", "volume", "filer", "s3"]) {
            for (;;) {
                const port = randomInt(12000, 21000);
                const http = reserve(),
                    grpc = reserve();
                try {
                    await listen(http, port);
                    await listen(grpc, port + 10000);
                    reservations.push(http, grpc);
                    ports[name] = port;
                    break;
                } catch (error) {
                    if (http.listening) http.close();
                    if (grpc.listening) grpc.close();
                    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE")
                        throw error;
                }
            }
        }
        return ports;
    } finally {
        for (const server of reservations) server.close();
    }
}

export async function withBucket<T>(
    weed: string,
    root: string,
    trial: (target: S3Target) => Promise<T>,
) {
    const cwd = join(root, "weed");
    await mkdir(cwd, { mode: 0o700 });
    const ports = await miniPorts();
    const target: S3Target = {
        type: "s3",
        bucket,
        region: "us-east-1",
        prefix: "s13",
        endpoint: `http://${host}:${ports.s3}`,
        accessKeyId: randomBytes(10).toString("hex"),
        secretAccessKey: randomBytes(24).toString("hex"),
        signingKey: randomBytes(32).toString("hex"),
    };
    const child = spawn(
        weed,
        [
            "mini",
            `-dir=${cwd}`,
            `-ip=${host}`,
            `-ip.bind=${host}`,
            ...Object.entries(ports).map(
                ([name, port]) => `-${name}.port=${port}`,
            ),
            "-grpc.localSocketDir=.",
            "-filer.localSocket=./filer.sock",
            "-s3.localSocket=./s3.sock",
            "-master.telemetry=false",
            "-webdav=false",
            "-admin.ui=false",
            "-mq.broker=false",
            "-vector=false",
            "-s3.port.iceberg=0",
            "-s3.port.lance=0",
            "-s3.autoCreateBucket=false",
            `-bucket=${bucket}`,
            "-stopTimeoutSeconds=2",
        ],
        {
            cwd,
            stdio: "ignore",
            env: {
                HOME: cwd,
                TMPDIR: cwd,
                AWS_ACCESS_KEY_ID: target.accessKeyId,
                AWS_SECRET_ACCESS_KEY: target.secretAccessKey,
            },
        },
    );
    let stopped = false;
    const closed = new Promise<void>((resolve) => {
        child.once("error", () => {
            stopped = true;
        });
        child.once("close", () => {
            stopped = true;
            resolve();
        });
    });
    try {
        const deadline = performance.now() + 60_000;
        while (true) {
            assert.ok(
                !stopped && performance.now() < deadline,
                "S3_START_FAILED",
            );
            const probe = await fetch(`${target.endpoint}/${bucket}`, {
                method: "HEAD",
                redirect: "error",
                signal: AbortSignal.timeout(1000),
            }).catch(() => null);
            if (probe?.status === 403) break;
            await wait(100);
        }
        const result = await trial(target);
        assert.ok(!stopped);
        return result;
    } finally {
        if (!stopped) child.kill("SIGTERM");
        const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
        try {
            await closed;
        } finally {
            clearTimeout(timeout);
        }
    }
}

// Keep the signed Host and Content-Length intact. Flush only a prefix of a
// real dump to mini, then disconnect both ends before the PUT can complete.
export async function interruptPut(
    target: S3Target,
    attempt: (broken: S3Target) => Promise<void>,
) {
    let cut = false;
    const proxy = createServer((input, output) => {
        if (
            input.method !== "PUT" ||
            !input.url?.endsWith("/data.dump") ||
            !input.headers.authorization?.includes(
                `Credential=${target.accessKeyId}/`,
            ) ||
            !(Number(input.headers["content-length"]) > 1)
        ) {
            output.destroy();
            return;
        }
        input.once("data", (chunk: Buffer) => {
            input.pause();
            const upload = request(target.endpoint, {
                method: "PUT",
                path: input.url,
                headers: input.headers,
                agent: false,
            });
            upload.on("error", () => output.destroy());
            output.on("close", () => upload.destroy());
            upload.write(chunk.subarray(0, 1), (error) => {
                cut = !error;
                upload.destroy();
                output.destroy();
            });
        });
    });
    const port = await listen(proxy, 0);
    try {
        await attempt({ ...target, endpoint: `http://${host}:${port}` });
        assert.ok(cut, "S3_PUT_NOT_INTERRUPTED");
    } finally {
        proxy.close();
        proxy.closeAllConnections();
    }
}

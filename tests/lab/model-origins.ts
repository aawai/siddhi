import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, readlinkSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { Server } from "node:net";
import type {
    ModelPurpose,
    OriginPermission,
    SourceKind,
} from "../../shared/providers.ts";
import {
    authorizeOrigin,
    openModel,
    resolveEndpoint,
} from "../../src/models/transport.ts";
import { Rejection } from "../../src/write.ts";

const [directory, parent, uid, gid] = process.argv.slice(2);
const hosts = {
    public: "11.245.192.11",
    private: "10.84.7.2",
    loopback: "127.0.0.1",
};

function isolated() {
    assert.equal(process.platform, "linux");
    assert(Number(uid) > 0 && Number(gid) > 0);
    assert.equal(process.getuid?.(), Number(uid));
    assert.equal(process.getgid?.(), Number(gid));
    assert(parent && parent !== readlinkSync("/proc/self/ns/net"));
    const status = readFileSync("/proc/self/status", "utf8");
    assert.match(status, /^NoNewPrivs:\s+1$/m);
    assert.match(status, /^Groups:[ \t]*$/m);
    for (const name of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"])
        assert.match(status, new RegExp(`^${name}:\\s+0+$`, "m"));
    assert.equal(process.env.NODE_EXTRA_CA_CERTS, `${directory}/ca.crt`);
    assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, undefined);

    // Inspect all links (including down/unnumbered ones) and all routing tables
    // through rtnetlink: /sys/class/net may still reflect the parent namespace.
    const ip = (...args: string[]) =>
        JSON.parse(execFileSync("ip", ["-j", ...args], { encoding: "utf8" }));
    const links = ip("address", "show");
    assert.equal(links.length, 1);
    assert.equal(links[0].ifname, "lo");
    assert(
        links[0].flags.includes("UP") && links[0].flags.includes("LOOPBACK"),
    );
    const addresses = new Set<string>(
        links[0].addr_info.map(({ local }: { local: string }) => local),
    );
    addresses.delete("::1");
    assert.deepEqual(addresses, new Set(Object.values(hosts)));
    for (const family of ["-4", "-6"]) {
        for (const route of ip(family, "route", "show", "table", "all")) {
            assert.equal(route.dev, "lo");
            assert(["local", "broadcast", "multicast"].includes(route.type));
            assert(
                route.dst &&
                    route.dst !== "default" &&
                    !route.dst.endsWith("/0"),
            );
        }
    }
}

const servers: Server[] = [];
const apiKey = randomUUID();
async function listen(host: string, tls: "valid" | "invalid" | null, port = 0) {
    const counts = { connections: 0, requests: 0 };
    const receive: http.RequestListener = (req, res) => {
        counts.requests++;
        if (
            req.headers.host !== authority ||
            req.headers.authorization !== `Bearer ${apiKey}`
        ) {
            res.writeHead(400).end();
            return;
        }
        if (req.url === "/redirect/models") {
            res.writeHead(307, { location: `${origin}/v1/models` }).end();
            return;
        }
        if (
            req.url !== (req.method === "POST" ? "/v1/responses" : "/v1/models")
        ) {
            res.writeHead(400).end();
            return;
        }
        req.resume();
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
    };
    const server = tls
        ? https.createServer(
              {
                  key: readFileSync(`${directory}/${tls}.key`),
                  cert: readFileSync(`${directory}/${tls}.crt`),
              },
              receive,
          )
        : http.createServer(receive);
    servers.push(server);
    server.on("connection", () => counts.connections++);
    server.listen(port, host);
    await once(server, "listening");
    const bound = server.address();
    assert(bound && typeof bound !== "string");
    const authority = `${host}:${bound.port}`;
    const origin = `${tls ? "https" : "http"}://${authority}`;
    return { origin, port: bound.port, counts };
}

async function send(
    base: string,
    grants: OriginPermission[],
    purpose: ModelPurpose = "catalog",
) {
    const signal = AbortSignal.timeout(5000);
    const target = await resolveEndpoint(base, signal);
    const response = await openModel(authorizeOrigin(target, purpose, grants), {
        protocol: "openai",
        apiKey,
        signal,
        operationId: randomUUID(),
        ...(purpose === "generation"
            ? { path: "responses", body: "{}" }
            : { path: "models" }),
    });
    assert.equal(await response.text(), "{}");
}

function rejected(request: Promise<void>, code = "MODEL_TARGET") {
    return assert.rejects(
        request,
        (error) => error instanceof Rejection && error.code === code,
    );
}

async function exercise(kind: SourceKind, plaintext: boolean) {
    const host = hosts[kind];
    const { origin, port, counts } = await listen(
        host,
        plaintext ? null : "valid",
    );
    const base = `${origin}/v1`;
    const grant: OriginPermission = {
        origin,
        kind,
        purpose: "catalog",
        plaintext,
        allow: true,
    };
    const byDefault = kind === "public" && !plaintext;
    await rejected(send(base, [{ ...grant, allow: false }]));
    await rejected(send(base, [{ ...grant, plaintext: !plaintext }]));
    await rejected(send(base.replace("://", `://${randomUUID()}@`), [grant]));
    if (!byDefault) {
        await rejected(send(base, []));
        await rejected(send(base, [grant], "probe"));
        await rejected(send(base, [grant], "generation"));
        await rejected(
            send(base, [
                { ...grant, kind: kind === "public" ? "private" : "public" },
            ]),
        );
        await rejected(
            send(base, [
                {
                    ...grant,
                    origin: origin.replace(
                        /^https?/,
                        plaintext ? "https" : "http",
                    ),
                },
            ]),
        );
        const other = await listen(host, plaintext ? null : "valid");
        await rejected(send(`${other.origin}/v1`, [grant]));
        assert.deepEqual(other.counts, { connections: 0, requests: 0 });
        if (kind === "loopback" && plaintext) {
            const alias = await listen("127.0.0.2", null, port);
            await rejected(send(`${alias.origin}/v1`, [grant]));
            assert.deepEqual(alias.counts, { connections: 0, requests: 0 });
        }
    } else {
        const wrong = await listen(host, "invalid");
        await rejected(send(`${wrong.origin}/v1`, []), "MODEL_FAILED");
        assert.deepEqual(wrong.counts, { connections: 1, requests: 0 });
    }
    assert.deepEqual(counts, { connections: 0, requests: 0 });
    const name = `${kind}-${plaintext ? "http" : "https"}`;
    console.log(`${name}-denied ${counts.requests}`);
    await send(base, byDefault ? [] : [grant]);
    await send(base, [{ ...grant, purpose: "probe" }], "probe");
    await send(base, [{ ...grant, purpose: "generation" }], "generation");
    assert.equal(counts.requests, 3);
    await rejected(send(`${origin}/redirect`, [grant]), "MODEL_REDIRECT");
    assert.equal(counts.requests, 4);
    console.log(`${name} ${counts.requests}`);
}

try {
    isolated();
    for (const kind of ["public", "private", "loopback"] as const) {
        await exercise(kind, false);
        await exercise(kind, true);
    }
} catch {
    console.error("model-lab 1");
    process.exitCode = 1;
} finally {
    for (const server of servers) server.close();
}

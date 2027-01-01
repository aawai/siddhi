import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { softwareFixture } from "./git.ts";

// Exercise the actual push transport and ref lease. Only this disposable bare
// repository receives writes. Dropping its response simulates a lost receipt.
export async function localForge(t: TestContext) {
    const root = await mkdtemp(join(tmpdir(), "siddhi-branch-"));
    const previous = {
        SIDDHI_GIT_REPOSITORIES: process.env.SIDDHI_GIT_REPOSITORIES,
        SIDDHI_GIT_PUBLICATIONS: process.env.SIDDHI_GIT_PUBLICATIONS,
        SIDDHI_GIT_CA_FILE: process.env.SIDDHI_GIT_CA_FILE,
    };
    t.after(async () => {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        await rm(root, { recursive: true, force: true });
    });
    const { remote, baseline } = await softwareFixture(root, true);
    const bare = join(root, "sample.git");
    await rename(remote, bare);
    const env = {
        PATH: process.env.PATH,
        HOME: root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
    };
    const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: bare, env, encoding: "utf8" }).trim();
    git("config", "http.receivepack", "true");
    const cert = join(root, "cert.pem"),
        key = join(root, "key.pem"),
        tokenFile = join(root, "token");
    execFileSync(
        "openssl",
        [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=127.0.0.1",
            "-addext",
            "subjectAltName=IP:127.0.0.1",
            "-keyout",
            key,
            "-out",
            cert,
        ],
        { cwd: root, stdio: "ignore" },
    );
    const token = crypto.randomUUID();
    await writeFile(tokenFile, token, { mode: 0o600 });
    const state = { writes: 0, drop: false };
    const server = createServer(
        { cert: await readFile(cert), key: await readFile(key) },
        async (req, res) => {
            const url = new URL(req.url!, "https://127.0.0.1");
            const push = url.pathname === "/team/sample.git/git-receive-pack";
            if (
                !/^\/team\/sample\.git\/(?:info\/refs|git-receive-pack|git-upload-pack)$/.test(
                    url.pathname,
                )
            ) {
                res.writeHead(404).end();
                return;
            }
            if (
                (push ||
                    url.searchParams.get("service") === "git-receive-pack") &&
                req.headers.authorization !==
                    "Basic " + Buffer.from("qa:" + token).toString("base64")
            ) {
                res.writeHead(403).end();
                return;
            }
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(chunk);
            const input = Buffer.concat(chunks);
            if (push) state.writes++;
            const response = execFileSync("git", ["http-backend"], {
                cwd: root,
                input,
                env: {
                    ...env,
                    GIT_HTTP_EXPORT_ALL: "1",
                    GIT_PROJECT_ROOT: root,
                    PATH_INFO: url.pathname.slice(5),
                    REQUEST_METHOD: req.method,
                    QUERY_STRING: url.search.slice(1),
                    CONTENT_TYPE: req.headers["content-type"],
                    CONTENT_LENGTH: String(input.length),
                    REMOTE_ADDR: "127.0.0.1",
                    REMOTE_USER: "qa",
                },
            });
            if (push && state.drop) {
                res.destroy();
                return;
            }
            const end = response.indexOf("\r\n\r\n");
            for (const line of response
                .toString("ascii", 0, end)
                .split("\r\n")) {
                const split = line.indexOf(": ");
                res.setHeader(line.slice(0, split), line.slice(split + 2));
            }
            res.end(response.subarray(end + 4));
        },
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
        server.close();
        server.closeAllConnections();
    });
    const address = server.address();
    if (!address || typeof address === "string")
        throw new Error("缺少回环端口");
    const repository = `https://127.0.0.1:${address.port}/team/sample.git`;
    process.env.SIDDHI_GIT_CA_FILE = cert;
    process.env.SIDDHI_GIT_REPOSITORIES = JSON.stringify([repository]);
    process.env.SIDDHI_GIT_PUBLICATIONS = JSON.stringify([
        { repository, username: "qa", tokenFile, immutableCandidates: true },
    ]);
    return { state, repository, baseline, git, token, tokenFile };
}

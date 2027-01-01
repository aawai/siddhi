import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
    mkdir,
    mkdtemp,
    readFile,
    rm,
    stat,
    writeFile,
} from "node:fs/promises";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { launchCluster, type Endpoint } from "../../src/database/cluster.ts";
import { pgBinary, pgRootFor } from "../../src/database/runtime.ts";
import { systemIdentifier } from "../../src/database/system-id.ts";

async function fixture(t: TestContext) {
    const root = await mkdtemp(join(tmpdir(), "siddhi-test-"));
    const options = {
        pgdata: join(root, "pgdata"),
        password: randomBytes(32).toString("hex"),
        initialize: true,
    };
    let stop: (() => Promise<void>) | undefined;
    t.after(async () => {
        await stop?.();
        await rm(root, { recursive: true, force: true });
    });
    async function launch(initialize = true, port?: number) {
        const cluster = await launchCluster({ ...options, initialize, port });
        stop = cluster.stop;
        return cluster;
    }
    return { options, launch };
}

async function query(endpoint: Endpoint, password: string, sql: string) {
    const client = new Client({
        host: endpoint.host,
        port: endpoint.port,
        user: "siddhi_admin",
        database: "postgres",
        password,
        connectionTimeoutMillis: 2000,
    });
    try {
        await client.connect();
        return (await client.query(sql)).rows;
    } finally {
        await client.end();
    }
}

test("同端口实例相互隔离，重复启动和停服不影响原实例", async (t) => {
    const { options: a, launch } = await fixture(t);
    const { options: b, launch: launchOther } = await fixture(t);
    const original = await launch();
    await query(original, a.password, "CREATE TABLE witness AS SELECT 42 AS n");
    const other = await launchOther(true, original.port);
    assert.notEqual(original.host, other.host);
    assert.equal((await stat(other.host)).mode & 0o777, 0o700);
    assert.deepEqual(await query(other, b.password, "SHOW listen_addresses"), [
        { listen_addresses: "" },
    ]);
    await assert.rejects(query(other, a.password, "SELECT 1"), {
        code: "28P01",
    });
    await assert.rejects(launchCluster(a), /PG_INIT_FAILED/);
    await assert.rejects(
        launchCluster({ ...a, initialize: false }),
        /PG_START_FAILED/,
    );
    await Promise.all([other.stop(), other.stop()]);
    assert.equal(existsSync(other.host), false);
    assert.deepEqual(await query(original, a.password, "TABLE witness"), [
        { n: 42 },
    ]);
});

test("就绪认证失败后关闭子进程，允许正确口令重启", async (t) => {
    const { options, launch } = await fixture(t);
    const cluster = await launch();
    await cluster.stop();
    await assert.rejects(
        launchCluster({ ...options, initialize: false, password: "invalid" }),
        /PG_START_FAILED/,
    );
    assert.equal(existsSync(join(options.pgdata, "postmaster.pid")), false);
    const restarted = await launch(false);
    assert.deepEqual(
        await query(restarted, options.password, "SELECT 1 AS n"),
        [{ n: 1 }],
    );
});

test("拒绝复用缺失或版本不符的数据，不覆盖已有目录", async (t) => {
    const { options } = await fixture(t);
    const reuse = { ...options, initialize: false };
    await assert.rejects(launchCluster(reuse), /PG_INVALID_DATA/);
    assert.equal(existsSync(options.pgdata), false);
    await mkdir(options.pgdata);
    await assert.rejects(launchCluster(options), /PG_INIT_FAILED/);
    const version = join(options.pgdata, "PG_VERSION");
    await writeFile(version, "18\n");
    await assert.rejects(launchCluster(reuse), /PG_INVALID_DATA/);
    assert.equal(await readFile(version, "utf8"), "18\n");
});

test("旧工具必须显式选择，不能回退到默认主版本或错开数据目录", async (t) => {
    const { options } = await fixture(t);
    const old = { ...options, pgMajor: 18 } as const;
    if (!existsSync(pgRootFor(18))) {
        assert.throws(() => pgBinary("pg_dump", 18), { code: "ENOENT" });
        await assert.rejects(launchCluster(old), /PG_INIT_FAILED/);
        assert.equal(existsSync(old.pgdata), false);
        return;
    }
    const cluster = await launchCluster(old);
    try {
        assert.deepEqual(
            await query(cluster, old.password, "SHOW server_version"),
            [{ server_version: "18.7" }],
        );
        assert.equal(
            await systemIdentifier(old.pgdata, undefined, 18),
            cluster.systemId,
        );
        assert.equal(
            pgBinary("pg_dump", 18),
            join(pgRootFor(18), "bin", "pg_dump"),
        );
    } finally {
        await cluster.stop();
    }
    await assert.rejects(
        launchCluster({ ...options, initialize: false }),
        /PG_INVALID_DATA/,
    );
    await assert.rejects(systemIdentifier(old.pgdata), /PG_INVALID_DATA/);
    assert.equal(
        await readFile(join(old.pgdata, "PG_VERSION"), "utf8"),
        "18\n",
    );
});

for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    test(`宿主收到 ${signal} 后释放实例，重启可读原数据`, async (t) => {
        const { options, launch } = await fixture(t);
        const module = new URL(
            "../../src/database/cluster.ts",
            import.meta.url,
        );
        const script = `
            import { launchCluster } from ${JSON.stringify(module.href)};
            process.once('message', async options => {
                const { host, port, pid } = await launchCluster(options);
                process.send({ host, port, pid });
            });
        `;
        const owner = spawn(
            process.execPath,
            ["--input-type=module", "--eval", script],
            { stdio: ["ignore", "ignore", "inherit", "ipc"] },
        );
        t.after(() => {
            if (!owner.killed) owner.kill();
        });
        const exited = once(owner, "exit");
        owner.send(options);
        const [endpoint] = await Promise.race([
            once(owner, "message"),
            exited.then(() => {
                throw new Error("宿主提前退出");
            }),
        ]);
        await query(
            endpoint,
            options.password,
            "CREATE TABLE saved AS SELECT 7 AS n",
        );
        owner.kill(signal);
        await exited;
        const deadline = performance.now() + 20000;
        while (existsSync(endpoint.host) && performance.now() < deadline) {
            await delay(50);
        }
        assert.equal(existsSync(endpoint.host), false);
        assert.equal(existsSync(join(options.pgdata, "postmaster.pid")), false);
        const restarted = await launch(false);
        assert.deepEqual(
            await query(restarted, options.password, "TABLE saved"),
            [{ n: 7 }],
        );
    });
}

for (const target of ["supervisorPid", "pid"] as const) {
    test(
        "unexpected death of " +
            target +
            " ends readiness and allows clean reuse",
        { timeout: 20000 },
        async (t) => {
            const root = await mkdtemp(join(tmpdir(), "siddhi-loss-"));
            t.after(() => rm(root, { recursive: true, force: true }));
            const options = {
                pgdata: join(root, "pgdata"),
                password: randomBytes(32).toString("hex"),
            };
            const cluster = await launchCluster({
                ...options,
                initialize: true,
            });
            await query(
                cluster,
                options.password,
                "create table witness as select 92 as n",
            );
            process.kill(cluster[target], "SIGKILL");
            const deadline = performance.now() + 10000;
            while (
                (cluster.running() ||
                    (target === "supervisorPid" &&
                        existsSync(join(options.pgdata, "postmaster.pid")))) &&
                performance.now() < deadline
            )
                await delay(50);
            assert.equal(cluster.running(), false);
            await assert.rejects(cluster.stop(), { code: "PG_STOP_FAILED" });
            if (target === "supervisorPid")
                assert.equal(
                    existsSync(join(options.pgdata, "postmaster.pid")),
                    false,
                );
            const restart = await launchCluster({
                ...options,
                initialize: false,
                systemId: cluster.systemId,
            });
            try {
                assert.deepEqual(
                    await query(restart, options.password, "table witness"),
                    [{ n: 92 }],
                );
            } finally {
                await restart.stop();
                await rm(cluster.host, { recursive: true, force: true });
            }
        },
    );
}

test("an already bound TCP port does not block a private Unix socket or lose its listener", async (t) => {
    const server = createServer((socket) => socket.end("witness"));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
        server.close();
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const { launch, options } = await fixture(t);
    const cluster = await launch(true, address.port);
    assert.deepEqual(await query(cluster, options.password, "select 1 as n"), [
        { n: 1 },
    ]);
    await cluster.stop();
    const socket = connect(address.port, "127.0.0.1");
    const [message] = await once(socket, "data");
    assert.equal(message.toString(), "witness");
    socket.destroy();
});

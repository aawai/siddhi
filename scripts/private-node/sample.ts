import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { appendFile, readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { privateFixture } from "../../tests/support/private-node.ts";

import {
    bridge,
    dispatch,
    formal,
    isolated,
    sameGroup,
} from "../scale/isolation.ts";
import { parameters, requireReference } from "../scale/reference.ts";

process.umask(0o077);
const smoke = process.env.S19_MODE === "smoke" || process.argv[3] === "--smoke";
if (formal) {
    assert(!smoke);
    await requireReference();
}
// The server stays in this process. The child performs all client I/O and
// samples the server tree externally, even while the server event loop stalls.
const report = process.argv[2];
if (
    process.platform !== "linux" ||
    !report ||
    (process.argv.length !== 3 &&
        !(process.argv.length === 4 && process.argv[3] === "--smoke"))
)
    throw new Error("请在 Linux 上指定新的采样输出文件（JSONL）");

// Hash only source and dependency/schema inputs, never the working tree's
// runtime data, configuration, generated caches or credentials.
async function sourceBuild() {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const files = ["package.json", "pnpm-lock.yaml", "reylo/schema.sql"];
    for (const dir of ["src", "shared", "reylo/migrations"]) {
        for (const entry of await readdir(join(root, dir), {
            recursive: true,
            withFileTypes: true,
        })) {
            if (entry.isFile() && /\.(ts|sql)$/.test(entry.name))
                files.push(relative(root, join(entry.parentPath, entry.name)));
        }
    }
    const hash = createHash("sha256");
    for (const name of files.sort()) {
        const bytes = await readFile(join(root, name));
        hash.update(name)
            .update("\0")
            .update(String(bytes.length))
            .update("\0")
            .update(bytes);
    }
    return "sha256:" + hash.digest("hex");
}

async function parent(pid: number) {
    const status = await readFile(`/proc/${pid}/status`, "utf8");
    const match = /^PPid:\s+(\d+)/m.exec(status);
    assert.ok(match);
    return Number(match[1]);
}

test("§9.8 独立私有节点 500 MB 三轮双向传输", async (t) => {
    const { root, credential, f } = await privateFixture(t);
    // Exclude exactly the embedded database supervisor subtree, not other
    // pre-existing children that could participate in transfers.
    const result = await f.db.pool.query<{
        pid: number;
        version: string;
        settings: Record<string, string>;
    }>(
        `select pg_backend_pid() as pid, current_setting('server_version') as version,
            jsonb_object_agg(name, current_setting(name)) as settings
         from pg_settings where name in (
            'shared_buffers', 'work_mem', 'maintenance_work_mem', 'effective_cache_size',
            'max_connections', 'max_worker_processes', 'max_parallel_workers',
            'fsync', 'synchronous_commit', 'full_page_writes', 'wal_level',
            'wal_buffers', 'max_wal_size', 'checkpoint_timeout', 'autovacuum',
            'statement_timeout', 'lock_timeout', 'block_size', 'jit'
         )`,
    );
    const { pid, version, settings } = result.rows[0];
    const supervisor = await parent(await parent(pid));
    assert.equal(await parent(supervisor), process.pid);
    if (isolated) await sameGroup(pid);
    const port = Number(new URL(f.api.origin).port);
    const args = [
        String(process.pid),
        String(port),
        report,
        root,
        credential,
        String(supervisor),
        f.action.id,
        JSON.stringify(f.grant.capabilities),
        JSON.stringify({
            mode: smoke
                ? "SMOKE-NOT-A-BASELINE"
                : formal
                  ? "M4-04-S19-formal"
                  : "M3-05-S19-initial",
            smoke,
            parameters,
            sourceBuild: await sourceBuild(),
            postgresql: { version, settings },
        }),
    ];
    let passed: boolean;
    if (isolated) {
        const close = await bridge(port, false);
        try {
            passed = await dispatch({ kind: "transfer", args });
        } finally {
            close();
        }
    } else {
        const child = fork(
            new URL("./sample-worker.ts", import.meta.url),
            args,
            { execArgv: [] },
        );
        const [code, signal] = await once(child, "exit");
        passed = !signal && code === 0;
    }
    const {
        rows: [accounting],
    } = await f.db.pool.query(
        `select (select count(*)::int from execution_orders) as orders,
            (select count(*)::int from execution_outputs) as outputs,
            (select count(*)::int from attachments where cancelled_at is null) as attachments,
            (select count(*)::int from attachments where completed_at is not null and received=bytes and digest=expected_digest) as complete`,
    );
    const expected = (smoke ? 1 : parameters.rounds) + 1;
    const accountingOK =
        accounting.orders === 0 &&
        accounting.outputs === expected &&
        accounting.attachments === expected &&
        accounting.complete === expected;
    await appendFile(
        report,
        JSON.stringify({
            kind: "result",
            ...accounting,
            expected,
            accountingOK,
            passed: passed && accountingOK,
        }) + "\n",
        { mode: 0o600 },
    );
    assert(passed && accountingOK, "采样未通过，请核对原始记录和各轮判定");
});

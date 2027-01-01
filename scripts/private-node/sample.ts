import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { privateFixture } from "../../tests/support/private-node.ts";

// The server stays in this process. The child performs all client I/O and
// samples the server tree externally, even while the server event loop stalls.
const report = process.argv[2];
if (process.platform !== "linux" || !report || process.argv.length !== 3)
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
    const child = fork(
        new URL("./sample-worker.ts", import.meta.url),
        [
            report,
            root,
            credential,
            String(supervisor),
            f.action.id,
            JSON.stringify(f.grant.capabilities),
            JSON.stringify({
                sourceBuild: await sourceBuild(),
                postgresql: { version, settings },
            }),
        ],
        { execArgv: [] },
    );
    const [code, signal] = await once(child, "exit");
    assert.equal(signal, null);
    assert.equal(code, 0, "采样未通过，请核对原始记录和各轮判定");
});

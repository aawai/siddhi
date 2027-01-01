import assert from "node:assert/strict";
import childProcess, { type ChildProcess } from "node:child_process";
import { hash } from "node:crypto";
import { once } from "node:events";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, join, relative } from "node:path";
import { isMainThread } from "node:worker_threads";

// Node also preloads --import modules in the SQL loader's worker. It has
// neither the updater's IPC channel nor its argv, and must remain untouched.
if (isMainThread) instrument();

function instrument() {
    // Only the disposable packaged updater is instrumented. Supervisors use
    // their own execArgv and environment, never a process-wide NODE_OPTIONS.
    const phase = process.env.SIDDHI_LAB_PHASE;
    delete process.env.SIDDHI_LAB_PHASE;
    assert.ok(
        process.send &&
            (phase === "import" || phase === "verify" || phase === "mismatch"),
    );
    process.umask(0o077);
    const pkg = process.cwd();
    const entry = realpathSync(process.argv[1]);
    assert.equal(entry, join(pkg, "scripts/update.ts"));
    assert.equal(realpathSync(process.execPath), join(pkg, "bin/node"));
    const require = createRequire(entry);
    const pgPath = realpathSync(require.resolve("pg"));
    assert.ok(pgPath.startsWith(join(pkg, "node_modules") + "/"));
    const pg: typeof import("pg") = require(pgPath);
    const build = hash("sha256", readFileSync(join(pkg, "SHA256SUMS")));
    const dump = join(pkg, ".runtime/pg18/bin/pg_dump");
    const restore = join(pkg, ".runtime/pg19/bin/pg_restore");

    function report(event: object) {
        process.send!({
            ...event,
            build,
            entry: relative(pkg, entry),
            runtime: relative(pkg, process.execPath),
            node: process.version,
            pg: relative(pkg, pgPath),
            pgDump: relative(pkg, dump),
            pgRestore: relative(pkg, restore),
        });
    }
    function pause(event: object): never {
        report(event);
        // Keep cleanup, receipt insertion and switch from racing the parent's kill.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
        process.exit(2);
    }

    async function interruptImport(
        child: ChildProcess,
        env: NodeJS.ProcessEnv,
    ) {
        // A spawn alone does not prove SQL ran. Observe an assigned transaction ID
        // on the staged socket, using only this test cluster's connection options.
        const observer = new pg.Client({
            host: env.PGHOST,
            port: Number(env.PGPORT),
            user: env.PGUSER,
            password: env.PGPASSWORD,
            database: "siddhi",
            connectionTimeoutMillis: 5000,
            query_timeout: 3000,
        });
        await observer.connect();
        while (child.exitCode === null && child.signalCode === null) {
            const { rowCount } =
                await observer.query(`select from pg_stat_activity
            where datname=current_database() and application_name='pg_restore'
              and backend_xid is not null and xact_start is not null
              and current_setting('server_version_num')::int / 10000 = 19`);
            if (rowCount === 1) {
                assert.ok(child.kill("SIGKILL"));
                const [, restoreSignal] = await once(child, "exit");
                pause({
                    phase,
                    restore: 2,
                    transactionActive: true,
                    restoreSignal,
                });
            }
        }
        pause({ failure: "restore-transaction-not-observed" });
    }

    let restores = 0;
    let target: string | undefined;
    let source: string | undefined;
    let injected = false;
    let imported = false;
    let dumped = false;
    childProcess.spawn = new Proxy(childProcess.spawn, {
        apply(spawn, self, args) {
            const [file, flags, options] = args;
            if (basename(file) === "pg_dump") {
                assert.equal(realpathSync(file), dump);
                source = options.env.PGHOST;
                assert.ok(source?.startsWith("/"));
                dumped = true;
            }
            if (basename(file) === "pg_restore") {
                assert.ok(dumped);
                assert.equal(realpathSync(file), restore);
            }
            const child: ChildProcess = Reflect.apply(spawn, self, args);
            if (
                basename(file) === "pg_restore" &&
                flags.includes("--single-transaction") &&
                ++restores === 2
            ) {
                target = options.env.PGHOST;
                assert.ok(target?.startsWith("/"));
                assert.notEqual(target, source);
                child.once("close", (code) => {
                    imported = code === 0;
                });
                if (phase === "import")
                    void interruptImport(child, options.env).catch(() =>
                        pause({ failure: "restore-observer" }),
                    );
            }
            return child;
        },
    });
    syncBuiltinESMExports();
    pg.Pool.prototype.query = new Proxy(pg.Pool.prototype.query, {
        apply(query, pool, args) {
            if (
                imported &&
                restores === 2 &&
                pool.options.host === target &&
                typeof args[0] === "string"
            ) {
                // Alter only the second imported PG 19 copy. The application's
                // own comparison must reject the actual rows, not a mocked result.
                if (
                    phase === "mismatch" &&
                    !injected &&
                    /from signatures\s*$/i.test(args[0])
                ) {
                    injected = true;
                    return (async () => {
                        const changed = await pool.query(
                            `update signatures set verdict='returned', reason='升级核验演练'
                             where verdict='accepted' and current_setting('server_version_num')::int / 10000 = 19 returning id`,
                        );
                        assert.equal(changed.rowCount, 1);
                        report({
                            phase,
                            restore: restores,
                            importExit: 0,
                            changedSignature: changed.rows[0].id,
                        });
                        return Reflect.apply(query, pool, args);
                    })();
                }
                if (
                    /insert into backups\b/i.test(args[0]) &&
                    args[1]?.[3] === "migration" &&
                    args[1]?.[5] === "verified"
                ) {
                    if (phase !== "verify") pause({ failure: "missed-import" });
                    pause({
                        phase,
                        restore: restores,
                        importExit: 0,
                        beforeReceipt: true,
                    });
                }
            }
            return Reflect.apply(query, pool, args);
        },
    });
}

import assert from "node:assert/strict";
import {
    chmod,
    mkdir,
    readFile,
    readdir,
    stat,
    writeFile,
} from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { buildIdentity } from "../../src/build.ts";
import { readBackup } from "../../src/database/archive.ts";
import { openDatabase, type Database } from "../../src/database/instance.ts";
import { readMarker } from "../../src/database/storage.ts";
import { systemIdentifier } from "../../src/database/system-id.ts";
import { rootForRecovery } from "../support/database.ts";
import { continuitySample, digest } from "./continuity-sample.ts";
import { application, inspect, tools } from "./upgrade-checks.ts";
import { account, type browserClient, startApi } from "../support/identity.ts";
import { previousSample, pg18Service } from "./predecessors.ts";
import { injectUpdateFault, update, runPackage } from "./upgrade-process.ts";

// Never mistake a prior interrupted attempt's verified receipt for the backup
// used by this switch. Read the full dump and immutable objects independently.
async function receipts(db: Database) {
    return (
        await db.pool.query<{
            id: string;
            state: string;
            checksum: string | null;
            error_code: string | null;
        }>(`select id,state,checksum,error_code from backups
        where trigger_kind='migration' order by created_at,id`)
    ).rows;
}

const output = process.env.SIDDHI_LAB_PROOF;
const pkg = process.env.SIDDHI_LAB_PACKAGE!;
const previousPkg = process.env.SIDDHI_LAB_PREVIOUS!;
assert.ok(pkg && previousPkg);
for (const path of [output, pkg, previousPkg])
    if (path !== undefined) assert.ok(isAbsolute(path));

for (const from of [19, 18] as const) {
    test(`S18 · PG ${from} → 19：备份门禁、原服务可用、切换与崩溃保写`, async (t) => {
        const started = new Date().toISOString();
        const app = await application(pkg);
        const source = await buildIdentity();
        const beforeTools = await tools(from === 19 ? previousPkg : pkg, from);
        const afterTools = await tools(pkg, 19);
        const dir = await rootForRecovery(t);
        const root = join(dir, "managed");
        const previousApp =
            from === 19 ? await application(previousPkg) : undefined;
        if (from === 19)
            await runPackage(root, previousPkg, async (owner) => {
                assert.equal((await owner.who()).user, null);
            });
        const s =
            from === 18
                ? await pg18Service(root, true, (db) =>
                      continuitySample(t, db, dir),
                  )
                : await previousSample(t, previousPkg, root, dir);
        assert.equal(s.point.pgMajor ?? 19, from);
        const original = await readMarker(root);
        const journal = digest(
            await readFile(join(root, "journal/orders.jsonl")),
        );
        const probes: string[] = [];
        const assertKept = async (owner: ReturnType<typeof browserClient>) => {
            const team = (await owner.who()).workspaces.find(
                (w) => w.id === s.workspaceId,
            );
            for (const id of probes)
                assert.ok(
                    team?.projects.some((p) => p.id === id && p.private),
                    "前一轮原服务已写入的项目丢失",
                );
        };
        const exercise = async (owner: ReturnType<typeof browserClient>) => {
            await owner.write("/login", account("甲"));
            assert.equal((await owner.who()).epoch, s.epoch);
            assert.equal(
                (await owner.read<{ id: string }>("/items/" + s.signed.id)).id,
                s.signed.id,
            );
            await assertKept(owner);
            const { id } = await owner.write(
                `/workspaces/${s.workspaceId}/projects`,
                { name: "切换前读写 " + (probes.length + 1), private: true },
            );
            assert.ok(id);
            probes.push(id);
            await assertKept(owner);
            return id;
        };
        const old = async () => {
            assert.deepEqual(await readMarker(root), original);
            assert.equal(
                await systemIdentifier(join(root, "pgdata"), undefined, from),
                original.systemId,
            );
            const checkFacts = async (
                reopened: Database,
                projectId: string,
            ) => {
                const check = await inspect(
                    reopened,
                    from,
                    s,
                    dir,
                    journal,
                    undefined,
                    from === 19,
                );
                assert.deepEqual(check.marker, original);
                return { check, receipts: await receipts(reopened), projectId };
            };
            if (from === 18)
                return pg18Service(root, false, async (reopened) => {
                    const api = await startApi(reopened);
                    try {
                        assert.equal(
                            (await fetch(api.origin + "/api/ready")).status,
                            200,
                        );
                        return await checkFacts(
                            reopened,
                            await exercise(api.client()),
                        );
                    } finally {
                        await api.stop();
                    }
                });
            const projectId = await runPackage(root, previousPkg, exercise);
            const reopened = await openDatabase(root, "admin");
            try {
                return await checkFacts(reopened, projectId);
            } finally {
                await reopened.stop();
            }
        };
        const baseline = await old();
        assert.equal(baseline.receipts.length, 0);
        const backups = join(root, "backups");
        await chmod(backups, 0o500);
        const refused = await update(root, pkg, true).finally(() =>
            chmod(backups, 0o700),
        );
        const afterRefusal = await old();
        assert.equal(afterRefusal.receipts.length, 1);
        assert.equal(afterRefusal.receipts[0].state, "failed");
        assert.equal(afterRefusal.receipts[0].error_code, "EACCES");
        assert.deepEqual(afterRefusal.check, baseline.check);

        const interruptions = [];
        let verificationFailure;
        let prior = afterRefusal.receipts;
        if (from === 18) {
            for (const phase of ["import", "verify"] as const) {
                const interruption = await injectUpdateFault(root, phase);
                const resumed = await old();
                assert.deepEqual(
                    resumed.check,
                    baseline.check,
                    `${phase} 中断后业务事实变化`,
                );
                interruptions.push({ interruption, resumed });
            }
            const refusal = await injectUpdateFault(root, "mismatch");
            const resumed = await old();
            assert.deepEqual(
                resumed.check,
                baseline.check,
                "核验拒绝后原库业务事实变化",
            );
            verificationFailure = { refusal, resumed };
            prior = resumed.receipts;
        }

        const updated = await update(root, pkg, false);
        const current = await readMarker(root);
        assert.equal(current.pgMajor, 19);
        assert.notEqual(current.systemId, original.systemId);
        assert.equal(current.build, app.build);
        assert.equal(updated.receipt.build.sha256, app.build);
        assert.equal(updated.receipt.pgDump, from === 18 ? "18.7.0" : "19.0.0");
        assert.equal(updated.receipt.pgRestore, "19.0.0");
        const retired = (await readdir(root)).filter((name) =>
            name.startsWith("pgdata.update-"),
        );
        assert.equal(retired.length, 1);
        const previous = join(root, retired[0]);
        assert.equal(
            await systemIdentifier(previous, undefined, from),
            original.systemId,
        );
        for (const path of [previous, join(previous, "global/pg_control")])
            assert.equal((await stat(path)).mode & 0o222, 0);

        const verify = async (projectId?: string) => {
            const service = await openDatabase(root);
            try {
                assert.equal(
                    service.updated,
                    undefined,
                    "普通重启不应再次更新",
                );
                const check = await inspect(
                    service,
                    19,
                    s,
                    dir,
                    journal,
                    projectId,
                );
                assert.deepEqual(check.marker, current);
                const history = await receipts(service);
                const fresh = history.filter(
                    (r) => !prior.some((p) => p.id === r.id),
                );
                assert.equal(fresh.length, 1, "切换必须新增一份迁移备份");
                const [receipt] = fresh;
                assert.equal(receipt.state, "verified");
                const point = await readBackup(service, receipt.id);
                assert.equal(point.checksum, receipt.checksum);
                assert.equal(point.kind, "migration");
                assert.equal(point.pgMajor ?? 19, from);
                assert.equal(point.generation, s.point.generation);
                assert.deepEqual(point.objects, s.point.objects);
                return { check, receipt };
            } finally {
                await service.stop();
            }
        };
        // Retry after the intent is gone, as if the CLI success line had
        // been lost. Another full update would change the cluster and receipt.
        const retry = await update(root, pkg, false);
        assert.deepEqual(retry, updated);
        assert.deepEqual(await readMarker(root), current);
        const success = await verify();
        assert.equal(updated.receipt.backupId, success.receipt.id);
        const fault = await runPackage(
            root,
            pkg,
            async (owner) => {
                await owner.write("/login", account("甲"));
                const { id: projectId } = await owner.write(
                    `/workspaces/${s.workspaceId}/projects`,
                    { name: "切换后新增", private: true },
                );
                assert.ok(projectId);
                return {
                    phase: "service",
                    launcher: "./start",
                    signal: "SIGKILL",
                    projectId,
                };
            },
            true,
        );
        await runPackage(root, pkg, async (owner) => {
            await owner.write("/login", account("甲"));
            await assertKept(owner);
            const workspace = (await owner.who()).workspaces.find(
                (w) => w.id === s.workspaceId,
            );
            assert.ok(
                workspace?.projects.some(
                    (p) => p.id === fault.projectId && p.private,
                ),
            );
        });
        const restarted = await verify(fault.projectId);
        assert.deepEqual(restarted.receipt, success.receipt);
        assert.deepEqual(restarted.check.delivery, baseline.check.delivery);
        s.upstream.check(s.orders);
        if (output) {
            const proof = {
                scenario: "S18",
                started,
                ended: new Date().toISOString(),
                from,
                to: 19,
                app,
                source,
                previousApp,
                predecessor: {
                    program:
                        from === 18
                            ? "PG 18 sample service"
                            : "previous package",
                    seed: previousApp?.build ?? "PG 18 sample service",
                    port: "ephemeral loopback",
                    writesRetained: probes,
                },
                beforeTools,
                afterTools,
                t0: {
                    id: s.point.id,
                    checksum: s.point.checksum,
                    queued: s.orders[0].operationId,
                },
                t1: { journal, orders: s.orders, baseline },
                refused,
                afterRefusal,
                interruptions,
                verificationFailure,
                updated,
                retry,
                success,
                readOnlyPrevious: original.systemId,
                fault,
                restarted,
            };
            await mkdir(output, { mode: 0o700, recursive: true });
            await writeFile(
                join(output, `upgrade-${from}-19.json`),
                JSON.stringify(proof, null, 2) + "\n",
                {
                    mode: 0o600,
                },
            );
        }
    });
}

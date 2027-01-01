import assert from "node:assert/strict";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { migrate } from "reylo";
import {
    branchApproval,
    branchHistory,
    branchRecord,
} from "../../shared/branches.ts";
import type { Receipt } from "../../shared/items.ts";
import { launchCluster } from "../../src/database/cluster.ts";
import { openDatabase } from "../../src/database/instance.ts";
import { connect, initialise } from "../../src/database/pool.ts";
import { installation, markInstalled } from "../../src/database/storage.ts";
import { dataRoot, rootForRecovery } from "../support/database.ts";
import { threePeople } from "../support/identity.ts";
import { localForge } from "../support/m6-e-forge.ts";

test("S13 · 计量启用前恢复过的实例经真实迁移取得空流水起点，封锁后仍不可写", async (t) => {
    const root = await rootForRecovery(t);
    // Deploy the original release lock, as in the PG migration suite. No
    // manufactured recovery outcome or edited migration history.
    const legacy = await dataRoot(t);
    const dir = join(legacy, "reylo");
    const name = "20261231123712_installation.sql";
    await mkdir(join(dir, "migrations"), { recursive: true });
    await copyFile(
        join("reylo", "migrations", name),
        join(dir, "migrations", name),
    );
    await writeFile(
        join(dir, "reylo.lock"),
        `version: 1\nschema: 3f62783b\nmigrations:\n  - name: ${name}\n    checksum: 72e51cae\n`,
    );
    await writeFile(
        join(dir, "schema.sql"),
        (await readFile("reylo/schema.sql", "utf8")).split("\n\n")[0] + "\n",
    );
    const cwd = process.cwd();
    process.chdir(legacy);
    try {
        const { keys, pgdata } = await installation(root, true);
        const cluster = await launchCluster({
            pgdata,
            initialize: true,
            password: keys.admin,
        });
        try {
            await initialise(cluster.host, cluster.port, keys);
            const { pool } = connect(cluster.host, cluster.port, keys);
            try {
                await migrate(pool);
                const { rows } = await pool.query<{ id: string }>(
                    "insert into installation(generation) values(7) returning id",
                );
                await markInstalled(root, rows[0].id, cluster.systemId);
            } finally {
                await pool.end();
            }
        } finally {
            await cluster.stop();
        }
    } finally {
        process.chdir(cwd);
    }
    await mkdir(join(root, "pgdata.before-7"), { mode: 0o700 });
    const { repository, baseline, state } = await localForge(t);
    const db = await openDatabase(root);
    try {
        const proof = await db.pool.query(
            "select from execution_recovery where epoch=7 and verified and reviewed_at is not null and outcome @> '{\"legacy\":true}' and not exists(select from metering_journal)",
        );
        assert.equal(proof.rowCount, 1);
        const { a, scope } = await threePeople(t, db);
        const { id, revision } = await a.write<Receipt>("/items", {
            ...scope,
            operationId: crypto.randomUUID(),
            title: "核对旧恢复起点",
        });
        const prefix = `/items/${id}/git/checkouts`;
        const checkout = await a.write(prefix, {
            operationId: crypto.randomUUID(),
            revision,
            repository,
            ref: "main",
            paths: { allow: ["src/"], deny: [] },
        });
        const path = prefix + "/" + checkout.id + "/branches";
        assert.equal(branchHistory.parse(await a.read(path)).canCreate, true);
        const intent = {
            operationId: crypto.randomUUID(),
            revision,
            baseline,
            branch: "fix/legacy",
        };
        const approval = branchApproval.parse(await a.write(path, intent));
        const result = branchRecord.parse(
            await a.write(path + "/" + approval.id + "/confirm", {
                operationId: crypto.randomUUID(),
                approval,
            }),
        );
        assert.equal(result.status, "created");
        await db.pool.query(
            "insert into metering_journal(blocked) values('JOURNAL_UNTRUSTED')",
        );
        assert.equal(branchHistory.parse(await a.read(path)).frozen, true);
        assert.equal(
            (
                await a.post(path, {
                    ...intent,
                    operationId: crypto.randomUUID(),
                    branch: "fix/not-allowed",
                })
            ).status,
            422,
        );
        assert.equal(state.writes, 1);
    } finally {
        await db.stop();
    }
});

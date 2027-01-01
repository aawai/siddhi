import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { accountView } from "../../shared/accounts.ts";
import {
    executionDirectory,
    executionOverview,
} from "../../shared/execution.ts";
import { readBackup } from "../../src/database/archive.ts";
import type { PgMajor } from "../../src/database/distributions.ts";
import { migrationsPending } from "../../src/database/history.ts";
import type { Database } from "../../src/database/instance.ts";
import { readMarker } from "../../src/database/storage.ts";
import { account, rejected, startApi } from "../support/identity.ts";
import {
    digest,
    nodeAt,
    verifyDelivery,
    type Sample,
} from "./continuity-sample.ts";

const versions = { 18: "18.7", 19: "19.0" };
export async function tools(pkg: string, major: PgMajor) {
    const commands = ["postgres", "initdb", "pg_dump", "pg_restore"] as const;
    const pg = commands.map((tool) => {
        const path = join(pkg, `.runtime/pg${major}/bin`, tool);
        const version = execFileSync(path, ["--version"], {
            env: { LC_ALL: "C", PATH: "/usr/bin:/bin" },
            encoding: "utf8",
        }).trim();
        assert.equal(version, `${tool} (PostgreSQL) ${versions[major]}`);
        return [tool, versions[major]];
    });
    return Object.fromEntries(pg);
}

export async function application(pkg: string) {
    const target = `${process.platform}-${process.arch}`;
    const manifest = JSON.parse(
        await readFile(join(pkg, "manifest.json"), "utf8"),
    );
    assert.equal(manifest.target, target);
    assert.equal(manifest.postgres.pgMajor, 19);
    const node = execFileSync(join(pkg, "bin/node"), ["--version"], {
        env: { LC_ALL: "C", PATH: "/usr/bin:/bin" },
        encoding: "utf8",
    }).trim();
    assert.match(node, /^v26\.\d+\.\d+$/);
    assert.equal(node, "v" + manifest.node.version);
    const build = digest(await readFile(join(pkg, "SHA256SUMS")));
    return { target, node, launcher: "package", build };
}

export async function inspect(
    db: Database,
    major: PgMajor,
    s: Sample,
    dir: string,
    journal: string,
    projectId?: string,
    previousRelease = false,
) {
    const marker = await readMarker(db.root);
    assert.equal(marker.installationId, s.point.installationId);
    assert.equal(marker.pgMajor, major);
    assert.equal(db.id, marker.installationId);
    assert.equal(db.generation, s.point.generation);
    assert.equal(db.pgMajor, major);
    assert.ok(await db.ready());
    assert.equal(await migrationsPending(db.pool), previousRelease);
    const {
        rows: [data],
    } = await db.pool.query(`select pg_major,format_version,
        current_setting('server_version') as version,
        (select count(*)::int from execution_orders) as orders,
        (select count(*)::int from __reylo_migrations) as migrations
        from installation where singleton`);
    assert.equal(data.pg_major, major);
    assert.equal(data.format_version, marker.formatVersion);
    assert.equal(data.version, versions[major]);
    assert.equal(data.orders, s.orders.length);
    assert.equal(
        (await readFile(join(db.root, "pgdata/PG_VERSION"), "utf8")).trim(),
        String(major),
    );
    assert.deepEqual(await readBackup(db, s.point.id), s.point);
    assert.equal(
        digest(await readFile(join(db.root, "journal/orders.jsonl"))),
        journal,
    );
    const api = await startApi(db);
    try {
        const owner = api.client();
        await owner.write("/login", account("甲"));
        const who = await owner.who();
        assert.equal(who.user?.id, s.actorId);
        assert.equal(who.epoch, s.epoch);
        const team = who.workspaces.find((w) => w.id === s.workspaceId);
        assert.equal(team?.role, "owner");
        assert.ok(
            team?.members.some(
                (m) => m.id === s.executorId && m.role === "member",
            ),
        );
        assert.ok(!team.members.some((m) => m.id === s.outsiderId));
        if (projectId)
            assert.ok(
                team.projects.some(
                    (p) =>
                        p.id === projectId &&
                        p.ownerId === s.actorId &&
                        p.private,
                ),
            );
        await rejected(
            await api.client().post("/login", account("丙")),
            401,
            "INVALID_CREDENTIALS",
        );
        const old = await nodeAt(dir, api.origin, s.node.token!);
        await assert.rejects(old.renew(s.lease), /HTTP 401/);
        const directory = executionDirectory.parse(await owner.read(s.root));
        assert.ok(
            directory.nodes.some(
                (n) => n.id === s.node.id && n.disabled && n.revoked,
            ),
        );
        const run = executionOverview.parse(await owner.read(s.path)).actions[0]
            .runs[0];
        assert.equal(run.id, s.lease.runId);
        assert.ok(run.authGeneration > s.lease.authGeneration);
        const models = await s.directory(owner);
        assert.ok(
            models.enabled &&
                models.providers.some(
                    (p) =>
                        p.id === s.providerId &&
                        p.enabled &&
                        p.credential === "configured",
                ),
        );
        const delivery = await verifyDelivery(s, owner);
        assert.equal(delivery.digest, s.saved.digest);
        const bill = accountView.parse(
            await owner.read(
                `/workspaces/${s.workspaceId}/metering?projectId=${s.projectId}`,
            ),
        );
        assert.equal(bill.reservedMicros, 0);
        assert.equal(bill.frozenMicros, 0);
        assert.equal(bill.settledMicros, 8);
        assert.equal(bill.orders.length, s.orders.length);
        for (const expected of s.orders) {
            const order = bill.orders.find(
                (o) => o.operationId === expected.operationId,
            );
            assert.ok(order && !order.recovered);
            assert.equal(order.state, "settled");
            assert.equal(order.actualMicros, expected.actualMicros);
        }
        s.upstream.check(s.orders);
        assert.equal(s.upstream.requests.length, s.orders.length);
        return {
            marker,
            data,
            delivery,
            projectId,
            disabledMember: s.outsiderId,
            revokedNode: s.node.id,
            lease: {
                runId: run.id,
                authGeneration: run.authGeneration,
                state: run.state,
            },
            providerCredential: "configured",
            settledMicros: bill.settledMicros,
            requests: s.upstream.requests.length,
        };
    } finally {
        await api.stop();
    }
}

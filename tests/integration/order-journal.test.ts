import assert from "node:assert/strict";
import {
    chmod,
    link,
    readFile,
    rename,
    stat,
    symlink,
    unlink,
    writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { JournalRecord } from "../../shared/metering.ts";
import { openDatabase } from "../../src/database/instance.ts";
import type { DatabaseTarget } from "../../src/database/target.ts";
import { appendJournal, verifyJournal } from "../../src/metering/journal.ts";
import { fingerprint, transaction } from "../../src/write.ts";
import { database, dataRoot } from "../support/database.ts";

const refused = { status: 503, code: "JOURNAL_UNTRUSTED" };
function reserve() {
    return {
        workspaceId: crypto.randomUUID(),
        projectId: null,
        orderId: crypto.randomUUID(),
        operationId: crypto.randomUUID(),
        runId: crypto.randomUUID(),
        authGeneration: 1,
        state: "reserved" as const,
        reservedMicros: 100,
        actualMicros: null,
        requestDigest: "a".repeat(64),
    };
}

function journal(db: DatabaseTarget) {
    const directory = join(db.root, "journal");
    return {
        directory,
        path: join(directory, "orders.jsonl"),
        append: (change: Parameters<typeof appendJournal>[2] = reserve()) =>
            transaction(db.pool, (client) => appendJournal(client, db, change)),
        verify: () =>
            transaction(db.pool, (client) => verifyJournal(client, db), true),
    };
}

test("S10/S13: concurrent first reservations serialize and survive restart", async (t) => {
    const root = await dataRoot(t);
    const db = await openDatabase(root);
    const { append, verify, path, directory } = journal(db);
    const retained = join(directory, "retained-2.json");
    const inventory = JSON.stringify({ installationId: db.id, objects: [] });
    const first = reserve();
    try {
        await writeFile(retained, inventory, { mode: 0o600 });
        assert.equal((await verify()).sequence, 0);
        assert.equal(
            (await db.pool.query("select 1 from metering_journal")).rowCount,
            0,
        );
        await assert.rejects(
            append({ ...first, proof: "untrusted" } as typeof first),
            refused,
        );
        await assert.rejects(stat(path), { code: "ENOENT" });
        const rows = await Promise.all([
            append(first),
            ...Array.from({ length: 99 }, () => append()),
        ]);
        await append({ ...first, state: "sent" });
        const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
        assert.equal(lines.length, 101);
        for (const row of rows)
            assert.deepEqual(JSON.parse(lines[row.sequence - 1]), row);
        assert.equal((await stat(path)).mode & 0o777, 0o600);
        assert.ok((await stat(path)).size > 64 * 1024);
        assert.equal(await readFile(retained, "utf8"), inventory);
    } finally {
        await db.stop();
    }
    const reopened = await openDatabase(root);
    try {
        const restarted = journal(reopened);
        const result = await restarted.verify();
        assert.equal(result.latest.size, 100);
        assert.equal(result.latest.get(first.orderId)?.state, "sent");
        const settled = await restarted.append({
            ...first,
            state: "settled",
            actualMicros: 64,
        });
        assert.equal(settled.previous, result.checksum);
        assert.equal(settled.sequence, 102);
    } finally {
        await reopened.stop();
    }
});

test("S13: rollback after sync leaves evidence ahead, never auto-repaired", async (t) => {
    const db = await database(t);
    const { append, verify, path } = journal(db);
    const order = reserve();
    const insert = `insert into execution_orders
        (id,operation_id,workspace_id,action_id,run_id,epoch,auth_generation,
         provider_id,kind,actor_id,fingerprint,request_digest,state,reserved_micros)
        values ($1,$2,$3,uuidv7(),$4,1,1,uuidv7(),'tool',uuidv7(),$5,$5,'reserved',100)`;
    const params = [
        order.orderId,
        order.operationId,
        order.workspaceId,
        order.runId,
        order.requestDigest,
    ];
    const first = await transaction(db.pool, async (client) => {
        await client.query(insert, params);
        return appendJournal(client, db, order);
    });
    await assert.rejects(
        transaction(db.pool, async (client) => {
            await appendJournal(client, db, reserve());
            throw new Error("abort");
        }),
        /abort/,
    );
    const evidence = await readFile(path, "utf8");
    assert.equal(evidence.trimEnd().split("\n").length, 2);
    await assert.rejects(verify(), refused);
    await assert.rejects(append(), refused);
    assert.equal(await readFile(path, "utf8"), evidence);
    const { rows } = await db.pool.query(
        "select checksum from metering_journal",
    );
    assert.equal(rows[0].checksum, first.checksum);
});

test("S13: missing, malformed and unsafe evidence stops both append and recovery", async (t) => {
    const db = await database(t);
    const { append, verify, path, directory } = journal(db);
    const first = await append();
    await append();
    const original = await readFile(path, "utf8");
    async function rejectBoth() {
        await assert.rejects(append(), refused);
        await assert.rejects(verify(), refused);
    }
    for (const bad of [
        original.replace('"reservedMicros":100', '"reservedMicros":101'),
        original.replace('{"version":1', '{"version":1,"version":1'),
        original.slice(0, -1),
        original + '{"version":',
        JSON.stringify(first) + "\n",
        "",
        "a".repeat(100_000),
    ]) {
        await writeFile(path, bad);
        await rejectBoth();
        assert.equal(await readFile(path, "utf8"), bad);
    }
    await writeFile(path, original);
    await chmod(path, 0o640);
    await rejectBoth();
    await chmod(path, 0o600);
    await chmod(directory, 0o755);
    await rejectBoth();
    await chmod(directory, 0o700);
    const saved = path + ".saved";
    await rename(path, saved);
    await rejectBoth();
    await assert.rejects(stat(path), { code: "ENOENT" });
    await symlink(saved, path);
    await rejectBoth();
    await unlink(path);
    await link(saved, path);
    await rejectBoth();
    await unlink(saved);
    await rename(directory, directory + ".saved");
    await symlink(directory + ".saved", directory);
    await rejectBoth();
    assert.equal(await readFile(path, "utf8"), original);
});

test("S13: blocked evidence remains readable; restored epochs cannot regress", async (t) => {
    const db = await database(t);
    const initial = journal(db);
    const order = reserve();
    const first = await initial.append(order);
    await db.pool.query("update installation set generation=2");
    await assert.rejects(initial.append(), refused);
    const current = journal({ ...db, generation: 2 });
    const next = await current.append({ ...order, state: "sent" });
    assert.equal(next.epoch, 2);
    assert.equal(next.previous, first.checksum);
    await db.pool.query("update metering_journal set blocked='review'");
    await assert.rejects(current.append(), refused);
    assert.deepEqual((await current.verify()).latest.get(order.orderId), next);
    await db.pool.query("update metering_journal set blocked=null");
    const third = await current.append();
    // Even a correctly re-hashed last line and matching PG head must not
    // admit another installation, a gap, a fork or an invalid epoch.
    for (const change of [
        { installationId: crypto.randomUUID() },
        { sequence: 4 },
        { previous: first.checksum },
        { epoch: 1 },
        { epoch: 3 },
    ]) {
        const { checksum: _, ...body } = third;
        const modified = { ...body, ...change };
        const forged: JournalRecord = {
            ...modified,
            checksum: fingerprint(modified),
        };
        await writeFile(
            current.path,
            [first, next, forged]
                .map((row) => JSON.stringify(row) + "\n")
                .join(""),
        );
        await db.pool.query(
            "update metering_journal set sequence=$1,checksum=$2",
            [forged.sequence, forged.checksum],
        );
        await assert.rejects(current.verify(), refused);
        await assert.rejects(current.append(), refused);
    }
});

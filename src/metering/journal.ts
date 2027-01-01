import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { PoolClient } from "pg";
import { journalRecord, type JournalRecord } from "../../shared/metering.ts";
import {
    errorCode,
    privateDirectory,
    readMarker,
    syncDirectory,
} from "../database/storage.ts";
import type { DatabaseTarget } from "../database/target.ts";
import { fingerprint, Rejection } from "../write.ts";

type Target = Pick<DatabaseTarget, "id" | "generation" | "root">;
type Change = Omit<
    JournalRecord,
    | "version"
    | "installationId"
    | "epoch"
    | "sequence"
    | "at"
    | "previous"
    | "checksum"
>;
type Head = Pick<JournalRecord, "sequence" | "checksum">;
const genesis = { sequence: 0, checksum: "0".repeat(64) };

function untrusted(): never {
    throw new Rejection(503, "JOURNAL_UNTRUSTED", "独立流水待核对，暂停付费");
}

async function head(client: PoolClient, db: Target, change?: Change) {
    const writing = change !== undefined;
    const identity = await client.query(
        `select id,generation from installation${writing ? " for share" : ""}`,
    );
    const current = identity.rows[0];
    if (current?.id !== db.id || current.generation !== db.generation)
        untrusted();
    if (writing)
        await client.query(
            "insert into metering_journal default values on conflict do nothing",
        );
    const { rows } = await client.query(
        `select sequence,checksum,blocked from metering_journal${writing ? " for update" : ""}`,
    );
    if (writing && rows[0]?.blocked !== null) untrusted();
    const { sequence, checksum } = rows[0] ?? genesis;
    const n = Number(sequence);
    if (!Number.isSafeInteger(n)) untrusted();
    if (n === 0) {
        if (checksum !== genesis.checksum) untrusted();
        // The first reservation is inserted in this same transaction before
        // appending. No earlier order may exist without a journal head.
        const orders = await client.query(
            `select 1 from execution_orders where id is distinct from $1
             or state <> 'reserved' or epoch <> $2 or operation_id is distinct from $3
             or xmin is distinct from pg_current_xact_id_if_assigned()::xid limit 1`,
            [
                change?.state === "reserved" ? change.orderId : null,
                db.generation,
                change?.operationId ?? null,
            ],
        );
        if (orders.rowCount) untrusted();
    }
    return { sequence: n, checksum: String(checksum) };
}

function digest(record: JournalRecord) {
    return fingerprint({ ...record, checksum: undefined });
}

// Canonical schema order and exact bytes, including LF. Do not let JSON.parse
// silently discard duplicate fields or accept an unterminated last record.
async function scan(
    file: FileHandle,
    db: Target,
    expected: Head,
    latest?: Map<string, JournalRecord>,
) {
    let previous = genesis;
    let epoch = 0;
    let rest = "";
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
        const { bytesRead } = await file.read(buffer);
        if (!bytesRead) break;
        // v1 has only ASCII fields. Latin-1 maps each byte to one code unit.
        const chunk = rest + buffer.toString("latin1", 0, bytesRead);
        let start = 0;
        for (;;) {
            const end = chunk.indexOf("\n", start);
            if (end === -1) break;
            if (end - start > 2048) untrusted();
            const line = chunk.slice(start, end);
            const record = journalRecord.parse(JSON.parse(line));
            if (
                JSON.stringify(record) !== line ||
                record.installationId !== db.id ||
                record.epoch < epoch ||
                record.epoch > db.generation ||
                record.sequence !== previous.sequence + 1 ||
                record.previous !== previous.checksum ||
                record.checksum !== digest(record)
            )
                untrusted();
            previous = record;
            epoch = record.epoch;
            latest?.set(record.orderId, record);
            start = end + 1;
        }
        rest = chunk.slice(start);
        if (rest.length > 2048) untrusted();
    }
    if (
        rest ||
        previous.sequence !== expected.sequence ||
        previous.checksum !== expected.checksum
    )
        untrusted();
}

function stamp(stats: BigIntStats) {
    if (
        !stats.isFile() ||
        stats.nlink !== 1n ||
        stats.uid !== BigInt(process.getuid!()) ||
        (stats.mode & 0o7777n) !== 0o600n
    )
        untrusted();
    return `${stats.dev}:${stats.ino}:${stats.size}:${stats.ctimeNs}:${stats.mtimeNs}`;
}

// One managed installation per service. Reuse only our own synced append,
// never a PG head alone: a transaction may have rolled back after fsync.
let cached: (Head & { stamp: string; id: string; epoch: number }) | undefined;

async function evidence(
    db: Target,
    expected: Head,
    input: JournalRecord | Map<string, JournalRecord>,
) {
    const reading = input instanceof Map;
    const root = await privateDirectory(db.root);
    if (
        (await realpath(root)) !== root ||
        (await readMarker(root)).installationId !== db.id
    )
        untrusted();
    const directory = await privateDirectory(join(root, "journal"));
    const path = join(directory, "orders.jsonl");
    const existing = await lstat(path, { bigint: true }).catch((error) => {
        if (errorCode(error) !== "ENOENT") throw error;
        return null;
    });
    if (!!existing !== expected.sequence > 0) untrusted();
    if (!existing && reading) return;
    const before = existing && stamp(existing);
    const flags = reading
        ? constants.O_RDONLY
        : constants.O_RDWR |
          constants.O_APPEND |
          (existing ? 0 : constants.O_CREAT | constants.O_EXCL);
    const file = await open(
        path,
        flags | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        0o600,
    );
    try {
        const initial = await file.stat({ bigint: true });
        const opened = stamp(initial);
        if (existing ? before !== opened : initial.size !== 0n) untrusted();
        if (
            reading ||
            cached?.stamp !== opened ||
            cached.id !== db.id ||
            cached.epoch !== db.generation ||
            cached.sequence !== expected.sequence ||
            cached.checksum !== expected.checksum
        ) {
            await scan(file, db, expected, reading ? input : undefined);
            if (stamp(await lstat(path, { bigint: true })) !== opened)
                untrusted();
        }
        if (reading) return;
        const line = JSON.stringify(input) + "\n";
        await file.writeFile(line);
        await file.sync();
        if (!existing) await syncDirectory(directory);
        const after = await file.stat({ bigint: true });
        const synced = stamp(after);
        if (
            after.size !== initial.size + BigInt(Buffer.byteLength(line)) ||
            stamp(await lstat(path, { bigint: true })) !== synced
        )
            untrusted();
        cached = {
            id: db.id,
            epoch: db.generation,
            sequence: input.sequence,
            checksum: input.checksum,
            stamp: synced,
        };
    } finally {
        await file.close();
    }
}

// The caller owns BEGIN/COMMIT. Any subsequent rollback intentionally leaves
// independent evidence ahead of PG, blocking further dispatch until review.
export async function appendJournal(
    client: PoolClient,
    db: Target,
    change: Change,
): Promise<JournalRecord> {
    const previous = await head(client, db, change);
    const parsed = journalRecord.safeParse({
        ...change,
        version: 1,
        installationId: db.id,
        epoch: db.generation,
        sequence: previous.sequence + 1,
        at: new Date().toISOString(),
        previous: previous.checksum,
        checksum: genesis.checksum,
    });
    if (!parsed.success) untrusted();
    const record = parsed.data;
    record.checksum = digest(record);
    // Never expose raw parse failures (which can quote corrupt file content).
    await evidence(db, previous, record).catch(untrusted);
    await client.query(
        "update metering_journal set sequence=$1,checksum=$2 where singleton",
        [record.sequence, record.checksum],
    );
    return record;
}

// Only for a drained cluster. Even a blocked channel needs a complete,
// independent read of the evidence; never initialize, lock or repair it here.
export async function verifyJournal(client: PoolClient, db: Target) {
    const expected = await head(client, db);
    const latest = new Map<string, JournalRecord>();
    await evidence(db, expected, latest).catch(untrusted);
    return { ...expected, latest };
}

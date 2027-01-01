import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, open, rename, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { z } from "zod";
import { checkFile } from "../attachments/files.ts";
import { manifest, type Manifest } from "../database/archive.ts";
import { prepareRestore } from "../database/isolation.ts";
import {
    discardStage,
    reserveStage,
    stageDirectory,
} from "../database/stages.ts";
import { requireSpace } from "../database/objects.ts";
import {
    errorCode,
    failure,
    installation,
    privateDirectory,
    readPrivate,
    syncDirectory,
    writePrivate,
} from "../database/storage.ts";
import type { DatabaseTarget } from "../database/target.ts";
import {
    backupTarget,
    type BackupTarget,
    type ArchiveFile,
    type ArchiveStore,
} from "./target-spec.ts";

const seal = z.strictObject({
    version: z.literal(1),
    installationId: manifest.shape.installationId,
    id: manifest.shape.id,
    dumpBytes: z.int().positive(),
    manifestBytes: z.int().positive(),
    manifestDigest: manifest.shape.checksum,
});
const signedSeal = seal.extend({ mac: manifest.shape.checksum });
type Seal = z.infer<typeof seal>;

function authenticate(target: BackupTarget, record: Seal) {
    // Domain separate the archive seal from transport credentials. Only fixed
    // fields with a fixed order, not the serialization of an untrusted object.
    return createHmac("sha256", Buffer.from(target.signingKey, "hex"))
        .update(
            JSON.stringify([
                "siddhi.backup",
                record.version,
                record.installationId,
                record.id,
                record.dumpBytes,
                record.manifestBytes,
                record.manifestDigest,
            ]),
        )
        .digest();
}

async function store(
    db: DatabaseTarget,
    target: BackupTarget,
    id: string,
): Promise<ArchiveStore> {
    if (target.type === "mount")
        return (await import("./mount.ts")).mountStore(
            target,
            db.id,
            id,
            db.root,
        );
    return (await import("./s3.ts")).s3Store(target, db.id, id);
}

export async function verifyStream(
    input: Readable,
    expected: Pick<ArchiveFile, "bytes" | "digest">,
    file?: FileHandle,
) {
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of input) {
        bytes += chunk.byteLength;
        if (bytes > expected.bytes) throw failure("BACKUP_COPY_MISMATCH");
        hash.update(chunk);
        if (file) await file.writeFile(chunk);
    }
    if (bytes !== expected.bytes || hash.digest("hex") !== expected.digest)
        throw failure("BACKUP_COPY_MISMATCH");
}

async function descriptor(path: string, name: string, expected: string) {
    const bytes = Buffer.byteLength(expected);
    const digest = createHash("sha256").update(expected).digest("hex");
    if ((await checkFile(path, bytes)) !== digest)
        throw failure("BACKUP_COPY_MISMATCH");
    return { name, path, bytes, digest };
}

export async function publishBackup(
    db: DatabaseTarget,
    target: BackupTarget,
    point: Manifest,
) {
    const destination = await store(db, target, point.id);
    const local = await privateDirectory(join(db.root, "backups", point.id));
    const file = await descriptor(
        join(local, "manifest.json"),
        "manifest.json",
        JSON.stringify(point),
    );
    const dump = join(local, "data.dump");
    const dumpBytes = (await lstat(dump)).size;
    const info: Seal = {
        version: 1,
        installationId: db.id,
        id: point.id,
        dumpBytes,
        manifestBytes: file.bytes,
        manifestDigest: file.digest,
    };
    const proof = join(local, "seal.json");
    const encoded = JSON.stringify({
        ...info,
        mac: authenticate(target, info).toString("hex"),
    });
    await writePrivate(proof, encoded);
    const files: ArchiveFile[] = [
        {
            name: "data.dump",
            path: dump,
            bytes: dumpBytes,
            digest: point.checksum,
        },
    ];
    for (const { digest, bytes } of point.objects ?? [])
        files.push({
            name: "objects/" + digest,
            path: join(local, "objects", digest),
            bytes,
            digest,
        });
    // The marker is the only publication point for an object-store prefix.
    files.push(file, await descriptor(proof, "seal.json", encoded));
    await destination.publish(files);
}

async function readSeal(
    source: ArchiveStore,
    target: BackupTarget,
    installationId: string,
    id: string,
) {
    const stream = await source.open("seal.json");
    const data = Buffer.alloc(2048);
    let used = 0;
    for await (const chunk of stream) {
        if (used + chunk.byteLength > data.length)
            throw failure("INVALID_BACKUP_SEAL");
        data.set(chunk, used);
        used += chunk.byteLength;
    }
    let auth: z.infer<typeof signedSeal>;
    try {
        auth = signedSeal.parse(JSON.parse(data.toString("utf8", 0, used)));
    } catch {
        throw failure("INVALID_BACKUP_SEAL");
    }
    if (
        auth.id !== id ||
        auth.installationId !== installationId ||
        !timingSafeEqual(
            authenticate(target, auth),
            Buffer.from(auth.mac, "hex"),
        )
    )
        throw failure("INVALID_BACKUP_SEAL");
    return auth;
}

async function download(
    source: ArchiveStore,
    dir: string,
    name: string,
    bytes: number,
    digest: string,
) {
    const path = join(dir, name);
    const file = await open(path, "wx", 0o600);
    try {
        await verifyStream(await source.open(name), { bytes, digest }, file);
        await file.sync();
    } finally {
        await file.close();
    }
    return path;
}

// Exclusive admin path, not a second restore engine. Never execute SQL from
// a remote manifest without a trusted seal and full content verification.
export async function fetchBackup(
    db: DatabaseTarget,
    input: string,
): Promise<Manifest> {
    const key = manifest.shape.id.safeParse(input);
    if (!key.success) throw failure("INVALID_BACKUP");
    const id = key.data.toLowerCase();
    const target = await backupTarget();
    if (!target) throw failure("BACKUP_TARGET_REQUIRED");
    const base = await privateDirectory(join(db.root, "backups"));
    const path = join(base, id);
    try {
        await lstat(path);
        throw failure("BACKUP_ALREADY_LOCAL");
    } catch (e) {
        if (errorCode(e) !== "ENOENT") throw e;
    }
    const source = await store(db, target, id);
    const auth = await readSeal(source, target, db.id, id);
    // Owned staging is reclaimed under the installation lock after a crash.
    const ticket = await reserveStage(base, db.id);
    const root = stageDirectory(base, ticket);
    const stage = join(root, "backups", id);
    try {
        await mkdir(stage, { recursive: true, mode: 0o700 });
        await requireSpace(stage, BigInt(auth.manifestBytes));
        const header = await download(
            source,
            stage,
            "manifest.json",
            auth.manifestBytes,
            auth.manifestDigest,
        );
        // The stream digest authenticates the input. Also authenticate the
        // exact manifest bytes reopened from disk before trusting its fields.
        const document = await readPrivate(header);
        if (
            Buffer.byteLength(document) !== auth.manifestBytes ||
            createHash("sha256").update(document).digest("hex") !==
                auth.manifestDigest
        )
            throw failure("BACKUP_COPY_MISMATCH");
        const point = manifest.parse(JSON.parse(document));
        if (
            point.id !== id ||
            point.installationId !== db.id ||
            point.generation > db.generation
        )
            throw failure("INVALID_BACKUP");
        const objects = point.objects ?? [];
        await requireSpace(
            stage,
            objects.reduce(
                (n, o) => n + BigInt(o.bytes),
                BigInt(auth.dumpBytes),
            ),
        );
        await download(
            source,
            stage,
            "data.dump",
            auth.dumpBytes,
            point.checksum,
        );
        if (objects.length) {
            const dir = join(stage, "objects");
            await mkdir(dir, { mode: 0o700 });
            for (const { digest, bytes } of objects)
                await download(
                    source,
                    stage,
                    "objects/" + digest,
                    bytes,
                    digest,
                );
            await syncDirectory(dir);
        }
        await syncDirectory(stage);
        const { keys } = await installation(db.root, false);
        await prepareRestore(db, keys, id, "verify", root);
        await rename(stage, path);
        await syncDirectory(base);
        return point;
    } finally {
        await discardStage(base, db.id, ticket);
    }
}

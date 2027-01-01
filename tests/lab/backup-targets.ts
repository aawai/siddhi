import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
    mkdir,
    mkdtemp,
    readFile,
    realpath,
    rename,
    rm,
    stat,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { chunkBytes, type AttachmentInfo } from "../../shared/attachments.ts";
import type { BackupStatus } from "../../shared/backups.ts";
import { startBackups } from "../../src/backups/schedule.ts";
import type {
    BackupTarget,
    MountTarget,
} from "../../src/backups/target-spec.ts";
import { fetchBackup, publishBackup } from "../../src/backups/transfers.ts";
import { readBackup, type Manifest } from "../../src/database/archive.ts";
import { createBackup } from "../../src/database/backup.ts";
import { openDatabase, type Database } from "../../src/database/instance.ts";
import { errorCode, writePrivate } from "../../src/database/storage.ts";
import { signedDelivery } from "../support/delivery.ts";
import { peopleAt, samplePassword } from "../support/identity.ts";
import { listen } from "../../src/server.ts";
import { chromium, expect } from "@playwright/test";
import { interruptPut, withBucket } from "./backup-target-fixture.ts";

async function backupScreen(
    origin: string,
    output: string,
    target: string,
    verified: string,
) {
    await mkdir(output, { recursive: true, mode: 0o700 });
    const browser = await chromium.launch();
    try {
        const page = await browser.newPage({
            viewport:
                target === "s3"
                    ? { width: 390, height: 844 }
                    : { width: 1200, height: 900 },
        });
        const external: string[] = [];
        await page.route("**/*", (route) => {
            if (new URL(route.request().url()).origin === origin)
                return route.continue();
            external.push(route.request().resourceType());
            return route.abort();
        });
        await page.goto(origin);
        await page.getByLabel("账号名").fill("甲");
        await page.getByLabel(/口令/).fill(samplePassword);
        await page.getByRole("button", { name: "登录", exact: true }).click();
        const settings = page.getByRole("link", {
            name: "空间设置",
            exact: true,
        });
        if (target === "s3")
            await page.setViewportSize({ width: 1200, height: 900 });
        await settings.click();
        const section = page
            .locator("section")
            .filter({
                has: page.getByRole("heading", {
                    name: "实例备份",
                    exact: true,
                }),
            })
            .last();
        await expect(section).toContainText(verified);
        if (target === "s3")
            await page.setViewportSize({ width: 390, height: 844 });
        await expect(section).toContainText(
            target === "s3"
                ? "S3 兼容存储"
                : target === "mount"
                  ? "外部挂载目录"
                  : "仅本机备份不防整盘损坏",
        );
        if (target !== "local")
            await expect(section).toContainText("已有副本未被替换");
        assert.equal(
            await section.evaluate((element) => {
                const { scrollWidth, clientWidth } = element as unknown as {
                    scrollWidth: number;
                    clientWidth: number;
                };
                return scrollWidth <= clientWidth + 1;
            }),
            true,
        );
        await section.screenshot({
            path: join(output, "backup-" + target + ".png"),
        });
        assert.deepEqual(external, []);
    } finally {
        await browser.close();
    }
}

async function seed(origin: string) {
    const people = await peopleAt(origin);
    const { a } = people;
    const item = await signedDelivery(people);
    assert.ok(item.acceptedId);
    // Two full S3 parts and a short final range, not a single-PUT object.
    const data = Buffer.alloc(16 * 1024 ** 2 + 37, "S13 attachment recovery\n");
    const digest = createHash("sha256").update(data).digest("hex");
    const { id } = await a.write<AttachmentInfo>("/attachments", {
        operationId: randomUUID(),
        itemId: item.id,
        bytes: data.length,
        mime: "text/plain",
        name: "核验.txt",
    });
    const path = "/attachments/" + id;
    for (let offset = 0; offset < data.length; offset += chunkBytes) {
        await a.json(
            await a.send(path + "/chunks?offset=" + offset, {
                method: "POST",
                headers: {
                    Origin: origin,
                    "Content-Type": "application/octet-stream",
                },
                body: data.subarray(offset, offset + chunkBytes),
            }),
        );
    }
    await a.write(path + "/complete");
    return { a, data, digest, id, origin };
}

type Fixture = {
    origin: string;
    a: {
        read<T>(path: string): Promise<T>;
        write(path: string, body: unknown): Promise<unknown>;
    };
    data: Buffer;
    digest: string;
    id: string;
};

async function exercise(
    db: Database,
    fixture: Fixture,
    root: string,
    target: BackupTarget | null,
) {
    const started = performance.now();
    const { a, data, digest, id } = fixture;
    const status = () => a.read<BackupStatus>("/backups");
    async function configure(value: BackupTarget) {
        const file = join(root, "target.json");
        await writePrivate(file, JSON.stringify(value));
        process.env.SIDDHI_BACKUP_TARGET_FILE = file;
    }
    if (target) await configure(target);
    let staleStage: string | undefined;
    if (target?.type === "mount") {
        const stale = crypto.randomUUID();
        const partial = join(target.directory, db.id, ".partial-" + stale);
        await mkdir(partial, { recursive: true, mode: 0o700 });
        await writePrivate(join(partial, "data.dump"), "interrupted");
        await writePrivate(
            join(db.root, ".mount-" + target.volumeId),
            db.id + ":" + stale,
        );
        staleStage = partial;
    }
    const manual = await createBackup(db, "manual");
    if (target?.type === "mount") {
        // A damaged local header must never be re-signed, even if its
        // independently computed transfer digest would verify.
        const header = join(db.root, "backups", manual.id, "manifest.json");
        const saved = await readFile(header, "utf8");
        await writePrivate(
            header,
            JSON.stringify({ ...manual, checksum: "f".repeat(64) }),
        );
        await assert.rejects(publishBackup(db, target, manual), {
            code: "BACKUP_COPY_MISMATCH",
        });
        await writePrivate(header, saved);
    }
    if (staleStage) await assert.rejects(stat(staleStage), { code: "ENOENT" });
    const before = await status();
    assert.equal(before.lastSuccess?.id, manual.id);
    assert.equal(before.target, target?.type ?? "local");
    assert.equal(before.verifiedHere?.id, manual.id);
    if (target) {
        const body = JSON.stringify(before);
        assert.ok(
            !body.includes(target.signingKey) &&
                !body.includes(
                    target.type === "s3"
                        ? target.secretAccessKey
                        : target.directory,
                ),
        );
    }
    await a.write("/backups/schedule", {
        intervalMinutes: 1440,
        expectedNext: before.nextAt,
        runNow: true,
    });
    const stop = startBackups(db);
    try {
        await expect
            .poll(
                async () => {
                    const next = await status();
                    return (
                        next.lastSuccess?.kind === "scheduled" &&
                        next.lastSuccess.id !== manual.id &&
                        !!next.nextAt &&
                        Date.parse(next.nextAt) > Date.now()
                    );
                },
                { timeout: 120000 },
            )
            .toBe(true);
    } finally {
        await stop();
    }
    const scheduled = await readBackup(db, (await status()).lastSuccess!.id);
    assert.equal(scheduled.kind, "scheduled");
    assert.notEqual(manual.id, scheduled.id);
    const verified = (await status()).lastSuccess;
    assert.equal(verified?.id, scheduled.id);

    let failure: string | undefined;
    if (target?.type === "mount") {
        failure = "BACKUP_TARGET_UNAVAILABLE";
        const marker = join(target.directory, ".siddhi-backup-volume");
        await writePrivate(marker, randomUUID());
        await assert.rejects(createBackup(db, "manual"), { code: failure });
        await writePrivate(marker, target.volumeId);
    } else if (target?.type === "s3") {
        failure = "BACKUP_UPLOAD_FAILED";
        const seal = `${target.endpoint}/${target.bucket}/${target.prefix}/${db.id}/${scheduled.id}/seal.json`;
        const anonymous = await fetch(seal, {
            method: "HEAD",
            redirect: "error",
            signal: AbortSignal.timeout(5000),
        });
        assert.equal(anonymous.status, 403);
        await interruptPut(target, async (broken) => {
            await configure(broken);
            await assert.rejects(createBackup(db, "manual"), { code: failure });
        });
        await configure(target);
    }
    if (failure) {
        const after = await status();
        assert.deepEqual(after.lastSuccess, verified);
        assert.equal(after.lastAttempt?.error, failure);
        assert.notEqual(after.lastAttempt?.id, scheduled.id);
    }

    await backupScreen(
        fixture.origin,
        process.argv[2],
        target?.type ?? "local",
        scheduled.id,
    );
    async function recover(point: Manifest) {
        const archive = join(db.root, "backups", point.id);
        if (target) {
            // Demand the remote bytes even when the host still has a valid copy.
            await assert.rejects(fetchBackup(db, point.id), {
                code: "BACKUP_ALREADY_LOCAL",
            });
            await rename(archive, join(root, point.id));
            if (point.kind === "manual") {
                await configure({
                    ...target,
                    signingKey: randomBytes(32).toString("hex"),
                });
                assert.equal((await status()).verifiedHere, null);
                await assert.rejects(fetchBackup(db, point.id), {
                    code: "INVALID_BACKUP_SEAL",
                });
                await assert.rejects(stat(archive), { code: "ENOENT" });
                await configure(target);
                if (target.type === "mount") {
                    const source = join(
                        target.directory,
                        db.id,
                        point.id,
                        "manifest.json",
                    );
                    const saved = await readFile(source, "utf8");
                    await writePrivate(source, saved + " ");
                    await assert.rejects(fetchBackup(db, point.id), {
                        code: "BACKUP_COPY_MISMATCH",
                    });
                    await assert.rejects(stat(archive), { code: "ENOENT" });
                    await writePrivate(source, saved);
                }
            }
            assert.deepEqual(await fetchBackup(db, point.id), point);
        }
        const restored = await db.restore(point.id, false);
        assert.equal(restored.switched, false);
        assert.equal(restored.counts.candidates, 2);
        assert.equal(restored.counts.signatures, 2);
        assert.deepEqual(restored.manifest.objects, [
            { digest, bytes: data.length, attachments: [id] },
        ]);
        assert.deepEqual(
            await readFile(join(archive, "objects", digest)),
            data,
        );
        return { id: point.id, checksum: point.checksum, restored: true };
    }
    return {
        manual: await recover(manual),
        scheduled: await recover(scheduled),
        failure,
        elapsedMs: Math.round(performance.now() - started),
    };
}

async function run(root: string, volume: string, weed: string) {
    assert.notEqual((await stat(root)).dev, (await stat(volume)).dev);
    const mount: MountTarget = {
        type: "mount",
        directory: volume,
        volumeId: randomUUID(),
        signingKey: randomBytes(32).toString("hex"),
    };
    await writePrivate(join(volume, ".siddhi-backup-volume"), mount.volumeId);
    delete process.env.SIDDHI_BACKUP_TARGET_FILE;
    const db = await openDatabase(join(root, "installation"));
    try {
        const api = await listen({
            port: 0,
            database: () => db,
            ready: db.ready,
            log: () => {},
        });
        try {
            const fixture = await seed(`http://127.0.0.1:${api.port}`);
            return {
                local: await exercise(db, fixture, root, null),
                mount: await exercise(db, fixture, root, mount),
                s3: await withBucket(weed, root, (target) =>
                    exercise(db, fixture, root, target),
                ),
                attachmentDigest: fixture.digest,
                attachmentBytes: fixture.data.byteLength,
            };
        } finally {
            await api.stop();
        }
    } finally {
        await db.stop();
    }
}

async function main() {
    const output = process.argv[2];
    const { SIDDHI_LAB_WEED: weed, SIDDHI_LAB_VOLUME: base } = process.env;
    assert.ok(output && weed && isAbsolute(weed) && base && isAbsolute(base));
    const root = await mkdtemp(join(await realpath(tmpdir()), "s13-"));
    let proof;
    try {
        const volume = await mkdtemp(join(await realpath(base), "s13-"));
        try {
            proof = await run(root, volume, weed);
        } finally {
            await rm(volume, { recursive: true, force: true });
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
    await mkdir(output, { recursive: true, mode: 0o700 });
    await writeFile(
        join(output, "backup-targets.json"),
        JSON.stringify(proof, null, 2) + "\n",
        { mode: 0o600, flag: "wx" },
    );
}

await main().catch((error) => {
    const frames = String((error as Error).stack ?? "").match(
        /(?:backup-target[s-][a-z]*|transfers|mount|s3)\.ts:\d+:\d+/g,
    );
    console.error(
        JSON.stringify({
            error: errorCode(error),
            frames,
            assertion:
                error instanceof assert.AssertionError
                    ? error.operator
                    : undefined,
        }),
    );
    process.exitCode = 1;
});

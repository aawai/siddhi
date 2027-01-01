import assert from "node:assert/strict";
import { chmod } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { backupTarget } from "../../src/backups/target-spec.ts";
import { writePrivate } from "../../src/database/storage.ts";
import { dataRoot } from "../support/database.ts";

test("S13 · 目标显式配置后，缺失、宽权限、越界与非本机明文均拒绝，不能静默落回本机", async (t) => {
    const root = await dataRoot(t),
        path = join(root, "backup.json");
    const old = process.env.SIDDHI_BACKUP_TARGET_FILE;
    t.after(() => {
        if (old === undefined) delete process.env.SIDDHI_BACKUP_TARGET_FILE;
        else process.env.SIDDHI_BACKUP_TARGET_FILE = old;
    });
    process.env.SIDDHI_BACKUP_TARGET_FILE = path;
    const bad = {
        code: "INVALID_BACKUP_TARGET",
        message: "INVALID_BACKUP_TARGET",
        cause: undefined,
    };
    await assert.rejects(backupTarget(), bad);
    const spec = {
        type: "s3",
        signingKey: "b".repeat(64),
        endpoint: "https://objects.example",
        region: "us-east-1",
        bucket: "archive",
        accessKeyId: "local-sample",
        secretAccessKey: "only-in-the-configuration",
    };
    for (const change of [
        { endpoint: "http://objects.example" },
        { endpoint: "https://user:embedded@objects.example" },
        { endpoint: "https://objects.example?query" },
        { endpoint: "https://objects.example/scope" },
        { prefix: "../other" },
        { signingKey: "not-a-key" },
        { extra: true },
    ]) {
        await writePrivate(path, JSON.stringify({ ...spec, ...change }));
        await assert.rejects(backupTarget(), bad);
    }
    await writePrivate(path, JSON.stringify(spec));
    await chmod(path, 0o644);
    await assert.rejects(backupTarget(), bad);
});

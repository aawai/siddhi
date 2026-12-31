import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { TestContext } from "node:test";
import { openDatabase } from "../../src/database/instance.ts";

export async function dataRoot(t: TestContext) {
    const root = await mkdtemp(join(tmpdir(), "siddhi-test-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    return root;
}
export async function database(t: TestContext) {
    const root = await mkdtemp(join(tmpdir(), "siddhi-test-"));
    const instance = await openDatabase(root);
    t.after(async () => {
        await instance.stop();
        await rm(root, { recursive: true, force: true });
    });
    return instance;
}

export async function rootForRecovery(t: TestContext) {
    const root = await mkdtemp(join(tmpdir(), "siddhi-restore-"));
    t.after(async () => {
        await promisify(execFile)("chmod", ["-R", "u+rwX", root]);
        await rm(root, { recursive: true, force: true });
    });
    return root;
}

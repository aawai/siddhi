import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { executionFixture } from "./execution.ts";

export async function privateFixture(
    t: TestContext,
    deployment?: Parameters<typeof executionFixture>[3],
) {
    const f = await executionFixture(
        t,
        false,
        {
            capability: {
                outputs: ["text", "attachment"],
                permissions: ["read", "files", "checkpoint", "submit"],
            },
        },
        deployment,
    );
    const root = await mkdtemp(join(tmpdir(), "siddhi-node-"));
    t.after(() => rm(root, { force: true, recursive: true }));
    const credential = join(root, "connection.json");
    await writeFile(
        credential,
        JSON.stringify({ origin: f.api.origin, token: f.node.token }),
        { mode: 0o600, flag: "wx" },
    );
    return { f, root, credential };
}

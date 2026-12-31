import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = await mkdtemp(join(tmpdir(), "siddhi-e2e-"));
try {
    const child = spawn("playwright", ["test", ...process.argv.slice(2)], {
        stdio: "inherit",
        env: { ...process.env, SIDDHI_E2E_ROOT: root },
    });
    const [status] = await once(child, "exit");
    process.exitCode = status ?? 1;
} finally {
    await rm(root, { recursive: true, force: true });
}

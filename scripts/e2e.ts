import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { softwareFixture } from "../tests/support/git.ts";

const root = await mkdtemp(join(tmpdir(), "siddhi-e2e-"));
try {
    const { remote } = await softwareFixture(root, true);
    const child = spawn("playwright", ["test", ...process.argv.slice(2)], {
        stdio: "inherit",
        env: {
            ...process.env,
            SIDDHI_E2E_ROOT: root,
            SIDDHI_GIT_FIXTURE: remote,
            SIDDHI_GIT_REPOSITORIES: JSON.stringify([remote]),
        },
    });
    const [status] = await once(child, "exit");
    process.exitCode = status ?? 1;
    const reports = (await readdir(root)).filter((name) =>
        /^server-network-\d+\.json$/.test(name),
    );
    if (status === 0 && reports.length < 2)
        throw new Error("Missing application server network records");
    for (const name of reports) {
        const counts = JSON.parse(await readFile(join(root, name), "utf8"));
        console.info("Siddhi E2E server network", counts);
        if (counts.tcpAttempts !== 0) process.exitCode = 1;
    }
} finally {
    await rm(root, { recursive: true, force: true });
}

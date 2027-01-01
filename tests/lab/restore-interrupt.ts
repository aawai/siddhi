import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { isMainThread } from "node:worker_threads";

// Only the confirmed restore process gets this preload. Leave the durable
// intent and both clusters exactly where the real first rename put them.
if (
    isMainThread &&
    process.argv[1] === join(process.cwd(), "scripts/admin.ts") &&
    process.argv[2] === "restore" &&
    process.argv[4] === "--confirm" &&
    process.env.SIDDHI_DATA
) {
    const root = realpathSync(process.env.SIDDHI_DATA);
    const rename = fs.rename;
    fs.rename = async (from, to) => {
        await rename(from, to);
        if (
            from === join(root, "pgdata") &&
            to === join(root, "pgdata.before-2")
        )
            process.kill(process.pid, "SIGKILL");
    };
    syncBuiltinESMExports();
}

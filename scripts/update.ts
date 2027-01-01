import { openDatabase } from "../src/database/instance.ts";
import { pgDistribution } from "../src/database/distributions.ts";
import { requirePlatform } from "../src/database/runtime.ts";
import { errorCode, failure } from "../src/database/storage.ts";

async function update() {
    if (process.argv.length !== 2) throw failure("INVALID_ARGUMENTS");
    const db = await openDatabase(undefined, "update");
    try {
        if (!db.updated || !(await db.ready())) throw failure("NOT_READY");
        const platform = requirePlatform();
        const {
            rows: [installed],
        } = await db.pool.query(
            "select current_setting('server_version') as server, pg_major as major, format_version as format, generation from installation where singleton",
        );
        return {
            event: "updated",
            build: db.build,
            installed,
            backupId: db.updated.backupId,
            pgDump: pgDistribution(platform, db.updated.from).version,
            pgRestore: pgDistribution(platform, db.pgMajor).version,
        };
    } finally {
        await db.stop();
    }
}
try {
    console.info(JSON.stringify(await update()));
} catch (e) {
    const code = errorCode(e);
    const message =
        code === "ALREADY_RUNNING"
            ? "请先停止原服务并等待退出。"
            : "未确认更新完成，请保留原安装和数据，核对备份与诊断信息。请勿手动替换数据目录。";
    console.error(
        JSON.stringify({
            event: "update_failed",
            code,
            cause: errorCode((e as Error).cause),
            message,
        }),
    );
    process.exitCode = 1;
}

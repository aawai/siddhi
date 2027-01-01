import { NodeError } from "../private-node/client.ts";
import { runStudio } from "./worker.ts";

const usage = `用法：node scripts/studio/run.ts 私有连接文件 行动编号
连接文件须为当前用户独占（0600）；不要在命令行输入密钥。
只领取指定的已批准分镜行动，离线合成并提交候选。不会采纳、签署或发布。`;
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
} else if (args.length !== 2) {
    console.error(usage);
    process.exitCode = 1;
} else {
    const stop = new AbortController();
    const cancel = () => stop.abort();
    process.on("SIGINT", cancel);
    process.on("SIGTERM", cancel);
    process.on("SIGHUP", cancel);
    try {
        const receipt = await runStudio(
            args[0],
            args[1],
            stop.signal,
            (stage) => console.error(stage),
        );
        console.log(
            JSON.stringify({ state: receipt.state, eventId: receipt.eventId }),
        );
    } catch (error) {
        console.error(
            error instanceof NodeError
                ? error.message
                : "执行中止，请核对原回执，勿重复执行。",
        );
        process.exitCode = 1;
    } finally {
        process.off("SIGINT", cancel);
        process.off("SIGTERM", cancel);
        process.off("SIGHUP", cancel);
    }
}

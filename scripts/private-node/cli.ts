import { z } from "zod";
import { lease } from "../../shared/execution.ts";
import { maxRequestBytes } from "../../shared/http.ts";
import { id } from "../../shared/identity.ts";
import { connectNode, NodeError } from "./client.ts";

const usage = `用法：node scripts/private-node/cli.ts 凭据文件 命令 < 请求.json
凭据文件为本人独占的 JSON（权限 0600），含 origin（仅来源，无尾斜杠）、token。请勿将密钥放入命令行。
每次从标准输入读取一个 JSON 对象，输出一份 JSON 回执：
  poll      {capabilities:[{key,version}],active:[租约…]}，收到 stop 立即停工
  claim     {actionId,runId,generation,authGeneration,operationId}，仅选取轮询返回的一项
  run       {runId,after?}，按修订号查看进展、负责人答复和下一步材料
  event     {…租约字段,eventId,sequence,type,…}，按 /schemas 的 send_event 格式
            heartbeat 续租；progress 报进展；ask 后等答复再 continue；submit 提交；stopped 确认停工
  renew     {…租约字段}，查询当前序号并发送一次心跳
  wait      {…租约字段}，ask 后自动续租至负责人答复，返回最新 run，核对后再 continue
  upload    {lease,source,operationId}，断点续传沿用原操作编号和相同源文件
  download  {lease,fileId,target}，断点续传沿用目标路径，不覆盖已存在文件
  receipt   {eventId} 或 {operationId}，丢失响应时先核对，重试保持原编号和载荷
  cancel    {…租约字段,operationId,reason}
编号使用 UUID，事件序号为 run.sequence + 1。串行工作，领取后每 20 秒续租，等待答复时也须续租。
wait 和文件传输（含校验）期间自动续租，不要并发发送事件。续租或传输后用 run 重新读取序号。连接中断时停止工作，不更换节点或来源。`;

async function main(path: string, command: string) {
    const node = await connectNode(path);
    let size = 0;
    const buffers: Buffer[] = [];
    for await (const chunk of process.stdin) {
        size += chunk.length;
        if (size > maxRequestBytes) throw new NodeError("请求不得超过 1 MiB");
        buffers.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(buffers).toString("utf8"));
    const stop = new AbortController();
    const cancel = () => stop.abort();
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
    try {
        switch (command) {
            case "poll":
            case "claim":
            case "run":
            case "event":
            case "receipt":
            case "cancel":
                return node[command](data);
            case "renew":
            case "wait":
                return await node[command](lease.parse(data), stop.signal);
            case "upload": {
                const {
                    lease: active,
                    source,
                    operationId,
                } = z
                    .strictObject({
                        lease,
                        source: z.string().min(1),
                        operationId: id,
                    })
                    .parse(data);
                return await node.upload(active, source, operationId, {
                    signal: stop.signal,
                });
            }
            case "download": {
                const {
                    lease: active,
                    fileId,
                    target,
                } = z
                    .strictObject({
                        lease,
                        fileId: id,
                        target: z.string().min(1),
                    })
                    .parse(data);
                return await node.download(active, fileId, target, {
                    signal: stop.signal,
                });
            }
            default:
                throw new NodeError(usage);
        }
    } finally {
        process.off("SIGINT", cancel);
        process.off("SIGTERM", cancel);
    }
}
if (process.argv.length === 3 && process.argv[2] === "--help")
    console.log(usage);
else if (process.argv.length !== 4) {
    console.error(usage);
    process.exitCode = 1;
} else
    try {
        console.log(
            JSON.stringify(await main(process.argv[2], process.argv[3])),
        );
    } catch (error) {
        // Never echo input, server content, credential paths or fetch internals.
        console.error(
            error instanceof NodeError
                ? error.message
                : error instanceof z.ZodError || error instanceof SyntaxError
                  ? "请求或凭据格式无效，请查看 --help"
                  : "连接或文件操作失败，请停止执行并核对原回执和断点",
        );
        process.exitCode = 1;
    }

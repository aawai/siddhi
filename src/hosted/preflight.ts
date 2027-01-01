import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostedPlan, HostedOptions } from "../../shared/hosted.ts";
import { preflightSandbox } from "../sandbox/runtime.ts";
import { Rejection } from "../write.ts";
import { agentOptions } from "./protocol.ts";

export async function preflight(
    executable: string,
    plan: HostedPlan,
    model: HostedOptions["models"][number],
    gatewaySocket: string,
    shutdown: AbortSignal,
) {
    const workspace = await mkdtemp(join(tmpdir(), "siddhi-preflight-"));
    try {
        await preflightSandbox({
            ...agentOptions(executable, plan, model),
            workspace,
            gatewaySocket,
            signal: shutdown,
            deadline: new Date(Date.now() + 15000),
            onLine() {
                throw new Error("Unexpected preflight output");
            },
        });
    } catch {
        throw new Rejection(
            503,
            "SANDBOX_UNAVAILABLE",
            "执行隔离预检未通过，未派发任务",
        );
    } finally {
        await rm(workspace, { recursive: true, force: true });
    }
}

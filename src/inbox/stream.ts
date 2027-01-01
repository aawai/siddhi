import { setTimeout as sleep } from "node:timers/promises";
import { subscription } from "../../shared/inbox.ts";
import { pathId, sessionEpoch, type RequestContext } from "../api.ts";
import { Rejection } from "../write.ts";
import { snapshot } from "./visibility.ts";

const encoder = new TextEncoder();
const ready = encoder.encode(": ready\n\n");

export async function events(c: RequestContext) {
    const parsed = subscription.safeParse(c.req.query());
    if (!parsed.success)
        throw new Rejection(400, "INVALID_INPUT", "请重新获取通知");
    const baseline = parsed.data;
    if (baseline.epoch !== sessionEpoch(c))
        throw new Rejection(
            401,
            "EPOCH_CHANGED",
            "服务已切换或恢复，请重新确认",
        );
    // Authenticate before committing response headers and again on every poll.
    // Never retain a database connection while waiting for the next signal.
    // Hono restores the middleware's route index after returning a Response.
    // Capture parameters while the handler is active; re-authorize every poll.
    const workspaceId = pathId(c);
    const poll = () => snapshot(c, workspaceId, async () => ({}));
    let state = await poll();
    const cancel = new AbortController();
    const signal = AbortSignal.any([
        cancel.signal,
        c.req.raw.signal,
        c.get("shuttingDown"),
        AbortSignal.timeout(25000),
    ]);
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(ready);
        },
        async pull(controller) {
            try {
                while (!signal.aborted && state.epoch === baseline.epoch) {
                    if (
                        state.cursor !== baseline.cursor ||
                        state.stamp !== baseline.stamp
                    ) {
                        const data = JSON.stringify({
                            epoch: state.epoch,
                            cursor: state.cursor,
                        });
                        controller.enqueue(
                            encoder.encode(
                                `event: invalidate\ndata: ${data}\n\n`,
                            ),
                        );
                        break;
                    }
                    await sleep(400, undefined, { signal });
                    state = await poll();
                }
            } catch (error) {
                if (!signal.aborted && !(error instanceof Rejection)) {
                    controller.error(error);
                    return;
                }
            }
            if (!cancel.signal.aborted) controller.close();
        },
        cancel() {
            cancel.abort();
        },
    });
    return c.body(body, 200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store, no-transform",
        "X-Accel-Buffering": "no",
    });
}

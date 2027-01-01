import type { Pool } from "pg";
import { setTimeout as sleep } from "node:timers/promises";
import { transaction } from "./write.ts";
import { expireRuns } from "./execution/service.ts";
import { errorCode } from "./database/storage.ts";

// Do not run a second sweep while the first one waits on an event commit.
export function startLeaseClock(pool: Pool) {
    const controller = new AbortController();
    const { signal } = controller;
    async function sweep() {
        while (!signal.aborted) {
            try {
                await transaction(pool, expireRuns);
            } catch (error) {
                console.error(
                    JSON.stringify({
                        event: "lease_expiration_failed",
                        code: errorCode(error),
                    }),
                );
            }
            try {
                await sleep(5000, undefined, { signal });
            } catch (error) {
                if (!signal.aborted) throw error;
            }
        }
    }
    const done = sweep();
    return () => {
        controller.abort();
        return done;
    };
}
